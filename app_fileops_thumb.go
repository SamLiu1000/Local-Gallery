//go:build !bindings

package main

import (
	"go.etcd.io/bbolt"
)

// transferThumb 移动场景：把旧 ID 的缩略图改挂到新 ID（单事务内 get+put+delete），
// 避免移动后缩略图全部重新生成
func (a *App) transferThumb(oldID, newID string) {
	if a.thumbDB == nil {
		return
	}
	a.thumbDB.Update(func(tx *bbolt.Tx) error {
		b := tx.Bucket(thumbBucket)
		val := b.Get([]byte(oldID))
		if val == nil {
			return nil
		}
		cp := make([]byte, len(val))
		copy(cp, val)
		if err := b.Put([]byte(newID), cp); err != nil {
			return err
		}
		if err := b.Delete([]byte(oldID)); err != nil {
			return err
		}
		thumbMemRemove(oldID)
		return nil
	})
}

// duplicateThumb 复制场景：把旧 ID 的缩略图复制一份挂到新 ID
func (a *App) duplicateThumb(oldID, newID string) {
	if a.thumbDB == nil {
		return
	}
	a.thumbDB.Update(func(tx *bbolt.Tx) error {
		b := tx.Bucket(thumbBucket)
		val := b.Get([]byte(oldID))
		if val == nil {
			return nil
		}
		cp := make([]byte, len(val))
		copy(cp, val)
		return b.Put([]byte(newID), cp)
	})
}
