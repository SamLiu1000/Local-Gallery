//go:build bindings

package main

// bindings 构建标签下（wails 生成绑定/IDE）的缩略图操作空实现，
// 实际实现见 app_fileops_thumb.go（与 app_thumbnail.go 同属 !bindings）

func (a *App) transferThumb(oldID, newID string) {}

func (a *App) duplicateThumb(oldID, newID string) {}
