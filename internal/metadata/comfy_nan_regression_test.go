package metadata

import (
	"os"
	"testing"
)

// 回归测试：ComfyUI 偶尔在 prompt 图的 is_changed 字段写入非法 JSON 值 NaN，
// 导致整个 prompt chunk 无法 unmarshal，节点图解析被跳过，泛化回退把整段
// JSON 当成 Positive Prompt 呈现。解析必须先清理 NaN 再走节点图路径。
func TestComfyPromptWithNaNParsed(t *testing.T) {
	data, err := os.ReadFile(`..\..\分析样本\ComfyUI_00386_.png`)
	if err != nil {
		t.Skip("样本不存在:", err)
	}
	m := ParseFile(data, "ComfyUI_00386_.png")
	const want = "<sks> left side view elevated shot close-up"
	if m.Prompt != want {
		t.Errorf("Prompt = %q, want %q", m.Prompt, want)
	}
	if m.Params["SourceTool"] != "ComfyUI" {
		t.Errorf("SourceTool = %q, want ComfyUI", m.Params["SourceTool"])
	}
	if m.Params["Seed"] == "" {
		t.Errorf("Seed 参数缺失")
	}
}
