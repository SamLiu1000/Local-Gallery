//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

var (
	_modShell32                  = syscall.NewLazyDLL("shell32.dll")
	_modOle32                    = syscall.NewLazyDLL("ole32.dll")
	_procSHParseDisplayName      = _modShell32.NewProc("SHParseDisplayName")
	_procSHOpenFolderAndSelectIt = _modShell32.NewProc("SHOpenFolderAndSelectItems")
	_procILFree                  = _modShell32.NewProc("ILFree")
	_procCoInitializeEx          = _modOle32.NewProc("CoInitializeEx")
)

// appendLocateLog 把定位失败信息追加到用户数据目录的 startup.log。
// startup.log 由 main.go 的 logStartupf 体系管理（启动后关闭），这里独立
// 以追加方式打开写入，保证运行期错误也能留痕排查。
func (a *App) appendLocateLog(msg string) {
	dir := a.userDataDir
	if dir == "" {
		return
	}
	f, err := os.OpenFile(filepath.Join(dir, "startup.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0644)
	if err != nil {
		return
	}
	defer f.Close()
	f.WriteString(fmt.Sprintf("%s [locate] %s\n", time.Now().Format("15:04:05.000"), msg))
}

// openFolderAndSelect 在资源管理器中打开所在文件夹并高亮选中该文件。
// 用 Shell API 而非 `explorer /select,`：后者依赖 explorer 的目录枚举时序，
// 目标文件夹首次打开（冷枚举）时经常丢高亮，第二次才选中。
func (a *App) openFolderAndSelect(path string) error {
	// 规范化为绝对路径 + 反斜杠：SHParseDisplayName 对正斜杠或相对形式很挑剔
	p := filepath.Clean(path)
	p = strings.ReplaceAll(p, "/", "\\")
	p16, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		return fmt.Errorf("路径转换失败: %w", err)
	}
	// COM 要求：STA 初始化；线程已有其它模式时忽略冲突继续。
	_procCoInitializeEx.Call(0, 2)

	var pidl uintptr
	hr, _, _ := _procSHParseDisplayName.Call(
		uintptr(unsafe.Pointer(p16)),
		0,
		uintptr(unsafe.Pointer(&pidl)),
		0,
		0,
	)
	if hr != 0 || pidl == 0 {
		a.appendLocateLog(fmt.Sprintf("SHParseDisplayName 解析失败 hr=0x%x path=%s", hr, p))
		return fmt.Errorf("SHParseDisplayName 解析失败 (hr=0x%x)", hr)
	}
	defer _procILFree.Call(pidl)

	// ★ 已知 Windows 竞态：SHOpenFolderAndSelectItems 打开"新窗口"时会立即应用
	//   选择，但该窗口尚未枚举完目录内容，选择被静默丢弃（hr 仍为 S_OK）——
	//   表现为"第一次定位不高亮，第二次才选中"。窗口已存在且枚举完成后再调用
	//   则能粘住。因此：首次调用负责打开窗口，随后重试一次把选择补上；
	//   对已选中的窗口重复调用是幂等的，不会开第二个窗口。
	hr, _, _ = _procSHOpenFolderAndSelectIt.Call(pidl, 0, 0, 0)
	time.Sleep(400 * time.Millisecond)
	hr2, _, _ := _procSHOpenFolderAndSelectIt.Call(pidl, 0, 0, 0)
	if hr != 0 && hr2 != 0 {
		a.appendLocateLog(fmt.Sprintf("SHOpenFolderAndSelectItems 失败 hr=0x%x hr2=0x%x path=%s", hr, hr2, p))
		return fmt.Errorf("SHOpenFolderAndSelectItems 失败 (hr=0x%x)", hr)
	}
	return nil
}
