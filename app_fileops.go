package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"local-gallery/internal/database"
)

// ==================== 图片文件复制 / 移动 ====================
//
// 前端编辑模式的 batchMove/batchCopy 调用（WailsBridge.moveFiles/copyFiles）。
// 目标目录必须位于某个已导入根目录之内，否则图库无法索引新位置。
// 返回 {success, movedCount, errors}，与前端 gallery.js 的消费逻辑对齐。

// CopyFiles 把图片文件复制到目标目录（目标目录内的同名冲突逐个跳过并记入 errors）
func (a *App) CopyFiles(paths []string, targetDir string) map[string]interface{} {
	return a.applyFileOperation(paths, targetDir, false)
}

// MoveFiles 把图片文件移动到目标目录（目标目录内的同名冲突逐个跳过并记入 errors）
func (a *App) MoveFiles(paths []string, targetDir string) map[string]interface{} {
	return a.applyFileOperation(paths, targetDir, true)
}

// RemoveImageFiles 批量删除图片：删除磁盘上的实际文件，并清理缩略图、数据库记录
// 和按路径关联的用户数据（标签/收藏/提示词版本）。
// 文件删除失败的那张保留数据库记录（文件还在，索引不能指向丢失）。
func (a *App) RemoveImageFiles(ids []string) map[string]interface{} {
	if len(ids) == 0 {
		return map[string]interface{}{"success": true, "removed": 0, "errors": []string{}}
	}
	if a.imageDB == nil {
		return map[string]interface{}{"success": false, "removed": 0, "errors": []string{"数据库不可用"}}
	}

	errs := []string{}
	deletedIDs := make([]string, 0, len(ids))
	deletedPaths := make([]string, 0, len(ids))

	for _, id := range ids {
		e, err := a.imageDB.GetImageEntry(id)
		if err != nil || e == nil {
			// 无记录的 id 直接忽略
			continue
		}
		if err := os.Remove(e.Path); err != nil {
			if !os.IsNotExist(err) {
				// 前端按完整路径识别删除失败的图片（保留其图库记录）
				errs = append(errs, e.Path)
				continue
			}
			// 文件本就不存在，视为删除成功
		}
		deletedIDs = append(deletedIDs, id)
		deletedPaths = append(deletedPaths, e.Path)
	}

	// 复用现有清理链路（缩略图 + image_cache/FTS + folders 计数校准）
	a.removeImagesInternal(deletedIDs)

	// 清理按路径 key 的用户数据
	if a.imageDB != nil {
		for _, p := range deletedPaths {
			_ = a.imageDB.DeletePromptVersionsByPath(p)
		}
	}
	if a.userDataDB != nil {
		for _, p := range deletedPaths {
			_ = a.userDataDB.DeleteImageUserData(p)
		}
	}

	return map[string]interface{}{"success": true, "removed": len(deletedIDs), "errors": errs}
}

func (a *App) applyFileOperation(paths []string, targetDir string, move bool) map[string]interface{} {
	result := map[string]interface{}{"success": false, "movedCount": 0, "errors": []string{}}
	errs := []string{}

	verb := "复制"
	if move {
		verb = "移动"
	}

	if len(paths) == 0 {
		errs = append(errs, "未选择图片")
		result["errors"] = errs
		return result
	}
	if strings.TrimSpace(targetDir) == "" {
		errs = append(errs, "未指定目标文件夹")
		result["errors"] = errs
		return result
	}

	// 目标目录必须属于某个已导入根目录
	targetRoot := a.findRegisteredRootForDir(targetDir)
	if targetRoot == "" {
		errs = append(errs, "目标文件夹不在任何已导入的根目录内，请先导入目标所在目录")
		result["errors"] = errs
		return result
	}

	if err := os.MkdirAll(targetDir, 0755); err != nil {
		errs = append(errs, "创建目标文件夹失败: "+err.Error())
		result["errors"] = errs
		return result
	}

	movedCount := 0
	affectedRoots := map[string]bool{targetRoot: true}
	for _, src := range paths {
		srcRoot, err := a.moveOrCopyOne(src, targetDir, targetRoot, move)
		if err != nil {
			errs = append(errs, filepath.Base(src)+": "+err.Error())
			continue
		}
		if move && srcRoot != "" {
			affectedRoots[srcRoot] = true
		}
		movedCount++
	}

	// 校准受影响根目录的 folders 计数（目标 root 必然变化；移动时源 root 也变化）
	for root := range affectedRoots {
		if err := a.imageDB.RecomputeFolderCountsForRoot(root, nil); err != nil {
			fmt.Printf("[文件操作] 校准文件夹计数失败 %s: %v\n", root, err)
		}
	}
	a.invalidatePreviewCache()
	a.invalidateParamTags()

	result["movedCount"] = movedCount
	result["errors"] = errs
	result["success"] = movedCount > 0
	if movedCount == 0 && len(errs) == 0 {
		result["errors"] = append(errs, "没有图片被"+verb)
	}
	return result
}

// moveOrCopyOne 处理单个文件：复制文件内容 → 写新数据库记录 → （移动时）删源文件
// 和旧记录，并迁移按路径 key 的用户数据（标签/收藏/提示词版本）。返回源文件所属 root。
func (a *App) moveOrCopyOne(src, targetDir, targetRoot string, move bool) (string, error) {
	src = filepath.Clean(src)
	info, err := os.Stat(src)
	if err != nil {
		return "", fmt.Errorf("读取文件失败: %w", err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("不是文件")
	}

	// 源文件自身的 root（用于移动后校准源 root 计数）
	srcRoot := a.findRegisteredRootForDir(filepath.Dir(src))

	dst := filepath.Join(targetDir, info.Name())
	if strings.EqualFold(dst, src) {
		return "", fmt.Errorf("源与目标是同一位置")
	}
	if _, err := os.Stat(dst); err == nil {
		return "", fmt.Errorf("目标已存在同名文件")
	}

	// 旧数据库记录（含尺寸/content_hash 等，复制场景沿用）
	var old *database.ImageCacheEntry
	if a.imageDB != nil {
		if entries, err := a.imageDB.LoadImageCacheByPaths([]string{src}); err == nil && len(entries) > 0 {
			old = &entries[0]
		}
	}

	// 复制文件内容
	if err := copyFileContents(src, dst, info); err != nil {
		return "", err
	}

	// 移动：删源文件，失败则回滚已复制的目标文件
	if move {
		if err := os.Remove(src); err != nil {
			os.Remove(dst)
			return "", fmt.Errorf("删除源文件失败: %w", err)
		}
	}

	if a.imageDB == nil {
		return srcRoot, nil
	}

	// 新记录（ID 与扫描规则一致：md5(path::size::mtime)）
	relFolder, _ := filepath.Rel(targetRoot, targetDir)
	relFolder = strings.ReplaceAll(relFolder, "\\", "/")
	if relFolder == "." {
		relFolder = ""
	}
	entry := database.ImageCacheEntry{
		ID:           generateStableID(dst, info.Size(), info.ModTime().UnixMilli()),
		Path:         dst,
		Name:         info.Name(),
		Size:         info.Size(),
		LastModified: info.ModTime().UnixMilli(),
		CreatedAt:    getFileCreationTimeMillis(dst, info),
		Folder:       relFolder,
		RootPath:     targetRoot,
	}
	if old != nil {
		entry.Width = old.Width
		entry.Height = old.Height
		entry.IsVideo = old.IsVideo
		entry.DurationMS = old.DurationMS
		entry.MediaInfoJSON = old.MediaInfoJSON
		entry.ContentHash = old.ContentHash
	}
	if err := a.imageDB.SaveImageCacheBatch([]database.ImageCacheEntry{entry}); err != nil {
		return srcRoot, fmt.Errorf("写入数据库失败: %w", err)
	}

	// 缩略图：新 ID 无缩略图（懒加载生成）；移动时直接转移旧缩略图避免重新生成
	if old != nil && old.ID != entry.ID && a.thumbDB != nil {
		if move {
			a.transferThumb(old.ID, entry.ID)
		} else {
			a.duplicateThumb(old.ID, entry.ID)
		}
	}

	if move {
		if old != nil {
			// 删除旧路径的图片记录（FTS 由触发器同步）
			a.imageDB.DeleteImagesBatch([]string{old.ID})
		}
		_ = a.imageDB.MovePromptVersionsPath(src, dst)
		if a.userDataDB != nil {
			_ = a.userDataDB.MoveImageUserData(src, dst)
		}
	} else {
		_ = a.imageDB.CopyPromptVersionsPath(src, dst)
		if a.userDataDB != nil {
			_ = a.userDataDB.CopyImageUserData(src, dst)
		}
	}

	return srcRoot, nil
}

// findRegisteredRootForDir 返回 dir 所属的已导入根目录（dir 本身是根目录也成立），
// 大小写不敏感以适配 Windows 路径；不属于任何根目录时返回空串
func (a *App) findRegisteredRootForDir(dir string) string {
	dir = filepath.Clean(dir)
	a.mu.RLock()
	defer a.mu.RUnlock()
	for root := range a.registeredRoots {
		if strings.EqualFold(dir, root) {
			return root
		}
		// 前缀 + 分隔符，避免 "C:\pics2" 误匹配 "C:\pics"
		if strings.HasPrefix(strings.ToLower(dir), strings.ToLower(root)+string(filepath.Separator)) {
			return root
		}
	}
	return ""
}

func copyFileContents(src, dst string, info os.FileInfo) error {
	in, err := os.Open(src)
	if err != nil {
		return fmt.Errorf("打开源文件失败: %w", err)
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode())
	if err != nil {
		return fmt.Errorf("创建目标文件失败: %w", err)
	}

	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(dst)
		return fmt.Errorf("写入目标文件失败: %w", err)
	}
	if err := out.Close(); err != nil {
		os.Remove(dst)
		return fmt.Errorf("关闭目标文件失败: %w", err)
	}
	// 保留源文件的修改时间（ID 由 path::size::mtime 生成，保持时间让记录可对账）
	if err := os.Chtimes(dst, info.ModTime(), info.ModTime()); err != nil {
		fmt.Printf("[文件操作] 保留修改时间失败 %s: %v\n", dst, err)
	}
	return nil
}
