//go:build !windows

package main

import "fmt"

// openFolderAndSelect 非 Windows 平台无此 Shell API，走各平台的命令行回退。
func (a *App) openFolderAndSelect(path string) error {
	return fmt.Errorf("openFolderAndSelect not supported on this platform")
}
