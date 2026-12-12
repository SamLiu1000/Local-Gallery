package main

// app_watch.go — 焦点式文件监听（只监听当前正在浏览的文件夹）
//
// 目标：用户点开某个文件夹时，只对这一个文件夹（含其子树）建立文件监听；
// 切换到别的文件夹时卸载旧的、挂载新的。文件有增删/修改时做"最小范围"增量
// 刷新（refreshFolderInternal 只 diff 该子目录子树），随后发 scan:complete /
// folder:count 事件让前端自动更新——不需要手动点"刷新"。
//
// 为什么不做全量监听：本库有 19 个根分布在多个物理盘（含网络/移动盘），
// 全量递归挂载耗时长且部分盘不可达；焦点式挂载范围小、秒级就绪。
//
// 设计要点：
//   - 挂载入口：GetImages 首屏（offset==0）时调用 watchFocus(folder)。
//   - 串行 worker：连续快速点击多个文件夹时只处理最后一个（channel 去重）。
//   - 单个焦点子树目录数上限 2000，超出停止递归（超大库点开时防挂载过久）。
//   - 防抖：同一目录 1.5s 内的连续变化（AI 出图程序逐张保存等）合并为一次刷新。
//   - 并发安全：根正在被导入/全量扫描（scanningRoots）或后台暂停（bgPaused）时
//     不刷新，改为 5s 后重试；refreshFolderInternal 自身也有 stableID 幂等 diff。
//   - 非媒体文件的变化（如 .tmp、日志）不触发刷新。

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/fsnotify/fsnotify"
	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

const (
	watchDebounceDelay = 1500 * time.Millisecond
	watchRetryDelay    = 5 * time.Second
	watchMaxFocusDirs  = 2000 // 单个焦点子树最多挂载的目录数
)

// watchFocus 把监听焦点切换到 folder（异步、幂等：已是焦点则跳过）。
// 由 GetImages 首屏调用；连续点击只处理最后一次。
// ★ 焦点上提：点开子文件夹时焦点取其所属的已注册根目录（挂载 0.1~0.2s），
//   避免"焦点=某个日期子目录、出图却写到别的日期目录"导致监听扑空。
func (a *App) watchFocus(folder string) {
	if folder == "" {
		return
	}
	if root := a.matchingRootFor(folder); root != "" {
		folder = root
	}
	a.watchMu.Lock()
	defer a.watchMu.Unlock()
	if a.fileWatcher == nil {
		w, err := fsnotify.NewWatcher()
		if err != nil {
			logWatchf("[文件监听] 创建 watcher 失败: %v", err)
			return
		}
		a.fileWatcher = w
		a.watchedDirs = make(map[string]bool)
		a.watchPending = make(map[string]*time.Timer)
		go a.watchEventLoop(w)
	}
	// 已是该焦点（前端刷新后重拉 GetImages 会重复触发）：直接跳过，避免全卸重挂
	if a.watchFocusDir != "" &&
		strings.EqualFold(strings.ReplaceAll(a.watchFocusDir, "\\", "/"), strings.ReplaceAll(folder, "\\", "/")) {
		return
	}
	a.watchFocusDir = folder
	if a.watchFocusCh == nil {
		ch := make(chan string, 1)
		a.watchFocusCh = ch
		go a.watchFocusWorker(ch)
	}
	// 去重投递：channel 里始终只保留最新的目标文件夹
	select {
	case a.watchFocusCh <- folder:
	default:
		select {
		case <-a.watchFocusCh:
		default:
		}
		a.watchFocusCh <- folder
	}
}

// watchFocusWorker 串行处理焦点切换：卸载不属于新焦点子树的 watch，再挂载新焦点。
func (a *App) watchFocusWorker(ch chan string) {
	for folder := range ch {
		a.watchRetarget(folder)
	}
}

func (a *App) watchRetarget(folder string) {
	defer func() {
		if r := recover(); r != nil {
			logWatchf("[文件监听] 焦点切换 PANIC %s: %v", folder, r)
		}
	}()
	norm := strings.ToLower(strings.ReplaceAll(folder, "\\", "/"))

	a.watchMu.Lock()
	w := a.fileWatcher
	if w == nil {
		a.watchMu.Unlock()
		return
	}
	// 卸载所有不在新焦点子树内的旧 watch（上个焦点的目录）
	var toRemove []string
	for key := range a.watchedDirs {
		if key != norm && !strings.HasPrefix(strings.ReplaceAll(key, "\\", "/"), norm+"/") {
			toRemove = append(toRemove, key)
		}
	}
	for _, key := range toRemove {
		w.Remove(key)
		delete(a.watchedDirs, key)
	}
	a.watchMu.Unlock()

	if len(toRemove) > 0 {
		logWatchf("[文件监听] 焦点切换: %s（卸载旧焦点 %d 个目录）", folder, len(toRemove))
	} else {
		logWatchf("[文件监听] 焦点切换: %s", folder)
	}

	t0 := time.Now()
	n := a.watchAddTreeBounded(folder, watchMaxFocusDirs)
	if n == 0 {
		// 根挂载失败（目录不存在等）：清除焦点记录，下次点开时允许重试
		a.watchMu.Lock()
		a.watchFocusDir = ""
		a.watchMu.Unlock()
		logWatchf("[文件监听] 焦点挂载失败（目录不可访问）: %s", folder)
		return
	}
	logWatchf("[文件监听] 焦点挂载完成: %s（%d 个目录, %.1fs）", folder, n, time.Since(t0).Seconds())
	a.startWatchPoller(folder)
	a.persistWatchFocus(folder)
	// ★ 挂载后立即补刷一次：程序启动/焦点生效之前落盘的文件不会有变化事件，
	//   只有主动 diff 才能发现（用户"出图后才打开程序等待"的场景）。
	go func() {
		time.Sleep(1 * time.Second)
		a.doWatchRefresh(folder)
	}()
}

// startWatchPoller 轮询兜底：fsnotify 系统事件在部分环境不可靠（收不到任何事件），
// 每 2 秒 stat 焦点根及其直接子目录的 mtime，发现变化走同一防抖刷新链路。
// 一次 stat 微秒级，200 个子目录的轮询开销可忽略；与 fsnotify 双保险。
func (a *App) startWatchPoller(root string) {
	a.watchMu.Lock()
	if a.watchPollCancel != nil {
		close(a.watchPollCancel)
	}
	cancel := make(chan struct{})
	a.watchPollCancel = cancel
	a.watchMu.Unlock()

	snapshot := func() map[string]int64 {
		m := make(map[string]int64)
		if info, err := os.Stat(root); err == nil {
			m[root] = info.ModTime().UnixMilli()
		}
		items, err := os.ReadDir(root)
		if err != nil {
			return m
		}
		for _, it := range items {
			if !it.IsDir() {
				continue
			}
			p := filepath.Join(root, it.Name())
			if info, err := it.Info(); err == nil {
				m[p] = info.ModTime().UnixMilli()
			}
		}
		return m
	}

	go func() {
		defer func() {
			if r := recover(); r != nil {
				logWatchf("[文件监听] 轮询兜底 PANIC: %v", r)
			}
		}()
		mtimes := snapshot()
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-cancel:
				return
			case <-tick.C:
				now := snapshot()
				for dir, t := range now {
					if old, ok := mtimes[dir]; !ok || old != t {
						logWatchf("[文件监听] 轮询兜底发现变化: %s", dir)
						a.scheduleWatchRefresh(dir)
					}
				}
				mtimes = now
			}
		}
	}()
}

// watchStatePath 监听焦点持久化文件（重启后自动恢复监听，免去先点开文件夹）。
func (a *App) watchStatePath() string {
	return filepath.Join(a.userDataDir, "watch-state.json")
}

func (a *App) persistWatchFocus(folder string) {
	defer func() { recover() }() // 持久化失败不影响监听本身
	data, _ := json.Marshal(map[string]string{"focus": folder})
	os.WriteFile(a.watchStatePath(), data, 0644)
}

// restoreWatchFocus 启动时恢复上次的监听焦点（目录仍存在时）。
func (a *App) restoreWatchFocus() {
	defer func() {
		if r := recover(); r != nil {
			logWatchf("[文件监听] 恢复焦点 PANIC: %v", r)
		}
	}()
	data, err := os.ReadFile(a.watchStatePath())
	if err != nil {
		return
	}
	var state struct{ Focus string }
	if json.Unmarshal(data, &state) != nil || state.Focus == "" {
		return
	}
	if info, err := os.Stat(state.Focus); err != nil || !info.IsDir() {
		return
	}
	logWatchf("[文件监听] 恢复上次焦点: %s", state.Focus)
	a.watchFocus(state.Focus)
}

// matchingRootFor 找包含 folder 的最长匹配已注册根（大小写不敏感；folder 可为根自身）。
func (a *App) matchingRootFor(folder string) string {
	normLower := strings.ToLower(strings.ReplaceAll(folder, "\\", "/"))
	a.mu.RLock()
	defer a.mu.RUnlock()
	var matchedRoot string
	for root := range a.registeredRoots {
		rl := strings.ToLower(strings.ReplaceAll(root, "\\", "/"))
		if normLower == rl || strings.HasPrefix(normLower, rl+"/") {
			if len(rl) > len(strings.ToLower(strings.ReplaceAll(matchedRoot, "\\", "/"))) {
				matchedRoot = root
			}
		}
	}
	return matchedRoot
}

// stopFileWatchers 关闭监听（程序退出/切换用户目录时调用）。
func (a *App) stopFileWatchers() {
	a.watchMu.Lock()
	w := a.fileWatcher
	a.fileWatcher = nil
	a.watchFocusDir = ""
	if a.watchPollCancel != nil {
		close(a.watchPollCancel)
		a.watchPollCancel = nil
	}
	if a.watchedDirs != nil {
		a.watchedDirs = make(map[string]bool)
	}
	if a.watchPending != nil {
		for _, t := range a.watchPending {
			t.Stop()
		}
		a.watchPending = make(map[string]*time.Timer)
	}
	a.watchMu.Unlock()
	if w != nil {
		w.Close()
	}
}

// watchAddTreeBounded 递归挂载 root 及其子目录，目录数达到 maxDirs 停止递归。
// 返回本次新挂载的目录数。
func (a *App) watchAddTreeBounded(root string, maxDirs int) int {
	added := 0
	if a.watchAddDir(root) {
		added++
	}
	if added == 0 {
		return 0 // 根自身挂载失败（目录不存在/权限）：无意义继续
	}
	var walk func(dir string) bool // 返回 false 表示达到上限，停止递归
	walk = func(dir string) bool {
		items, err := os.ReadDir(dir)
		if err != nil {
			return true
		}
		for _, item := range items {
			if !item.IsDir() {
				continue
			}
			sub := filepath.Join(dir, item.Name())
			if a.watchAddDir(sub) {
				added++
				if added >= maxDirs {
					return false
				}
			}
			if !walk(sub) {
				return false
			}
		}
		return true
	}
	walk(root)
	return added
}

// watchAddDir 挂载单个目录（大小写不敏感去重）。幂等。
func (a *App) watchAddDir(dir string) bool {
	a.watchMu.Lock()
	defer a.watchMu.Unlock()
	if a.fileWatcher == nil {
		return false
	}
	key := strings.ToLower(dir)
	if a.watchedDirs == nil {
		a.watchedDirs = make(map[string]bool)
	}
	if a.watchedDirs[key] {
		return false
	}
	if err := a.fileWatcher.Add(dir); err != nil {
		logWatchf("[文件监听] 挂载失败 %s: %v", dir, err)
		return false
	}
	a.watchedDirs[key] = true
	return true
}

// watchRemoveTree 卸载 root 子树的所有 watch（根被移除时调用）。
func (a *App) watchRemoveTree(root string) {
	a.watchMu.Lock()
	defer a.watchMu.Unlock()
	if a.fileWatcher == nil {
		return
	}
	prefix := strings.ToLower(strings.ReplaceAll(root, "\\", "/")) + "/"
	for key := range a.watchedDirs {
		kn := strings.ToLower(strings.ReplaceAll(key, "\\", "/"))
		if kn == strings.TrimSuffix(prefix, "/") || strings.HasPrefix(kn, prefix) {
			a.fileWatcher.Remove(key)
			delete(a.watchedDirs, key)
		}
	}
}

// watchEventLoop 消费 fsnotify 事件：新目录补挂 watch；媒体文件变化触发防抖刷新。
func (a *App) watchEventLoop(w *fsnotify.Watcher) {
	for {
		select {
		case err, ok := <-w.Errors:
			if !ok {
				return
			}
			logWatchf("[文件监听] 错误: %v", err)
		case ev, ok := <-w.Events:
			if !ok {
				return
			}
			a.handleWatchEvent(ev)
		}
	}
}

func (a *App) handleWatchEvent(ev fsnotify.Event) {
	dir := filepath.Dir(ev.Name)

	if ev.Has(fsnotify.Create) {
		if info, err := os.Lstat(ev.Name); err == nil && info.IsDir() {
			// 新建/移入的目录：补挂 watch（含子树），并刷新该目录
			go a.watchAddTreeBounded(ev.Name, watchMaxFocusDirs)
			a.scheduleWatchRefresh(ev.Name)
			return
		}
	}

	// 非媒体文件变化（临时文件、sidecar 等）不触发刷新
	if !isMediaFile(ev.Name) && !ev.Has(fsnotify.Remove) {
		return
	}
	a.scheduleWatchRefresh(dir)
}

// scheduleWatchRefresh 防抖：同一目录短时间内的连续变化合并为一次增量刷新。
func (a *App) scheduleWatchRefresh(dir string) {
	logWatchf("[文件监听] 文件变化: %s（防抖 %.1fs 后增量刷新）", dir, watchDebounceDelay.Seconds())
	key := strings.ToLower(dir)
	a.watchMu.Lock()
	if a.fileWatcher == nil {
		a.watchMu.Unlock()
		return
	}
	if a.watchPending == nil {
		a.watchPending = make(map[string]*time.Timer)
	}
	if t, ok := a.watchPending[key]; ok {
		t.Reset(watchDebounceDelay)
		a.watchMu.Unlock()
		return
	}
	t := time.AfterFunc(watchDebounceDelay, func() {
		a.watchMu.Lock()
		delete(a.watchPending, key)
		a.watchMu.Unlock()
		a.doWatchRefresh(dir)
	})
	a.watchPending[key] = t
	a.watchMu.Unlock()
}

// doWatchRefresh 对变化目录执行增量刷新；目录已删除则向上找最近的存在祖先。
// 根正在扫描/后台暂停时延迟重试。
func (a *App) doWatchRefresh(dir string) {
	defer func() {
		if r := recover(); r != nil {
			logWatchf("[文件监听] 刷新 PANIC %s: %v", dir, r)
		}
	}()

	if a.bgPaused.Load() == 1 {
		logWatchf("[文件监听] 后台已暂停(bgPaused)，跳过刷新: %s", dir)
		return
	}

	// 找最长匹配的已注册根（与 refreshFolderInternal 相同的归属判定）
	normalized := strings.ReplaceAll(dir, "\\", "/")
	normLower := strings.ToLower(normalized)
	a.mu.RLock()
	var matchedRoot string
	for root := range a.registeredRoots {
		rl := strings.ToLower(strings.ReplaceAll(root, "\\", "/"))
		if normLower == rl || strings.HasPrefix(normLower, rl+"/") {
			if len(rl) > len(strings.ToLower(strings.ReplaceAll(matchedRoot, "\\", "/"))) {
				matchedRoot = root
			}
		}
	}
	a.mu.RUnlock()
	if matchedRoot == "" {
		logWatchf("[文件监听] 变化目录不属于任何已注册根，忽略: %s", dir)
		return
	}

	// 根正在被导入/全量扫描：等扫描结束后重试一次
	a.scanMu.Lock()
	busy := a.scanningRoots[matchedRoot]
	a.scanMu.Unlock()
	if busy {
		logWatchf("[文件监听] 根正在扫描中，%.0fs 后重试: %s", watchRetryDelay.Seconds(), dir)
		a.scheduleWatchRefreshRetry(dir)
		return
	}

	// 目录被删除：向上找最近的存在祖先（仍需位于根内）
	target := dir
	rootLower := strings.ToLower(strings.ReplaceAll(matchedRoot, "\\", "/"))
	for {
		if _, err := os.Stat(target); err == nil {
			break
		}
		parent := filepath.Dir(target)
		pl := strings.ToLower(strings.ReplaceAll(parent, "\\", "/"))
		if pl == rootLower || !strings.HasPrefix(pl, rootLower) {
			target = matchedRoot
			break
		}
		target = parent
	}

	logWatchf("[文件监听] 开始增量刷新: %s", target)
	t1 := time.Now()
	result := a.refreshFolderInternal(target)
	if result == nil || !result.Success {
		logWatchf("[文件监听] 增量刷新失败 %s: %v", target, result)
		return
	}
	if len(result.Added) == 0 && len(result.Removed) == 0 {
		logWatchf("[文件监听] 增量刷新完成：无增删（未变 %d, 耗时 %.1fs）: %s",
			result.Unchanged, time.Since(t1).Seconds(), target)
		return // 无实际变化，不发事件，避免前端无谓重拉
	}

	logWatchf("[文件监听] %s: 新增 %d, 删除 %d（耗时 %.1fs）→ 通知前端更新",
		target, len(result.Added), len(result.Removed), time.Since(t1).Seconds())
	normalizedTarget := strings.ReplaceAll(target, "\\", "/")
	if a.ctx != nil {
		wailsruntime.EventsEmit(a.ctx, "folder:count", map[string]interface{}{
			"folderPath": normalizedTarget,
			"count":      a.dbSubtreeCount(normalizedTarget),
		})
		wailsruntime.EventsEmit(a.ctx, "scan:complete", map[string]interface{}{
			"rootPath": matchedRoot,
			"count":    len(result.Added) + result.Unchanged,
			"added":    len(result.Added),
			"removed":  len(result.Removed),
		})
	}
}

// scheduleWatchRefreshRetry 扫描占用期的延迟重试（只重排一次定时器，链式等待扫描结束）。
func (a *App) scheduleWatchRefreshRetry(dir string) {
	key := strings.ToLower(dir)
	a.watchMu.Lock()
	defer a.watchMu.Unlock()
	if a.fileWatcher == nil {
		return
	}
	if a.watchPending == nil {
		a.watchPending = make(map[string]*time.Timer)
	}
	if t, ok := a.watchPending[key]; ok {
		t.Reset(watchRetryDelay)
		return
	}
	t := time.AfterFunc(watchRetryDelay, func() {
		a.watchMu.Lock()
		delete(a.watchPending, key)
		a.watchMu.Unlock()
		a.doWatchRefresh(dir)
	})
	a.watchPending[key] = t
}

// logWatchf 监听关键日志：同时写 stdout 与 startup.log（Wails GUI 下用户看不到
// stdout，落盘才能事后诊断"为什么不自动更新"）。
func logWatchf(format string, args ...interface{}) {
	msg := fmt.Sprintf(format, args...)
	fmt.Println(msg)
	logStartupf("%s", msg)
}
