package metadata

import (
	"os"
	"strings"
	"testing"
)

// 回归测试：仅有 EXIF chunk（TIFF 二进制，无任何提示词）的 WebP，
// 不得把 EXIF 二进制兜底成 Positive Prompt 呈现为乱码；
// EXIF 里的 ASCII 标签（如拍摄时间）应被解析为可读文本。
func TestWebPExifBinaryNotPrompt(t *testing.T) {
	data, err := os.ReadFile(`..\..\分析样本\videos_05412.webp`)
	if err != nil {
		t.Skip("样本不存在:", err)
	}
	m := ParseFile(data, "videos_05412.webp")
	if m.Prompt != "" {
		t.Errorf("Prompt 应为空, got %q", m.Prompt)
	}
	if !strings.Contains(m.Raw["exif"], "2025-06-25 00:23:38") {
		t.Errorf("EXIF 日期未被解析为可读文本: %q", m.Raw["exif"])
	}
	if strings.Contains(m.Raw["exif"], "\x00") {
		t.Errorf("EXIF 文本仍含二进制 null: %q", m.Raw["exif"])
	}
}
