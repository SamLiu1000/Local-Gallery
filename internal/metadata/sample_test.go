package metadata

import (
	"encoding/json"
	"os"
	"testing"
)

func TestSampleParse(t *testing.T) {
	data, err := os.ReadFile(`H:\aaaaaa软件仓库\Local Gallery\分析样本\ComfyUI_00386_.png`)
	if err != nil {
		t.Fatal(err)
	}
	m := ParseFile(data, "ComfyUI_00386_.png")
	t.Logf("Prompt=%q", m.Prompt)
	t.Logf("Negative=%q", m.NegativePrompt)
	b, _ := json.MarshalIndent(m, "", " ")
	if len(b) > 3000 {
		b = b[:3000]
	}
	t.Logf("full=%s", b)
}
