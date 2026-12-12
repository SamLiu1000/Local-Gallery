package metadata

import (
	"strings"
	"testing"
)

// 回归测试：ComfyUI 工作流文本节点里用户输入的 {...} 权重花括号不应丢失。
// api-format 的 inputs.text 会被 ComfyUI 规范化剥掉花括号，只有 workflow 的
// widgets_values 保留了用户原文，解析必须优先采用 workflow。
func TestComfyWorkflowBracePreserved(t *testing.T) {
	promptChunk := `{
		"6": {"class_type": "CLIPTextEncode", "inputs": {"text": "masterpiece, {cat}", "clip": ["4", 0]}},
		"7": {"class_type": "CLIPTextEncode", "inputs": {"text": "{blurry}, low quality", "clip": ["4", 0]}},
		"8": {"class_type": "KSampler", "inputs": {"positive": ["6", 0], "negative": ["7", 0], "seed": 42, "steps": 20, "cfg": 7}}
	}`
	workflowChunk := `{
		"last_node_id": 8,
		"nodes": [
			{"id": 6, "type": "CLIPTextEncode", "widgets_values": ["masterpiece, {cat}"]},
			{"id": 7, "type": "CLIPTextEncode", "widgets_values": ["{blurry}, low quality"]}
		]
	}`
	chunks := map[string]string{
		"prompt":   promptChunk,
		"workflow": workflowChunk,
	}
	pp := ParseTextChunks(chunks)
	if pp == nil {
		t.Fatalf("ParseTextChunks returned nil")
	}
	t.Logf("Prompt=%q NegativePrompt=%q SourceTool=%q", pp.Prompt, pp.NegativePrompt, pp.SourceTool)
	if !strings.Contains(pp.Prompt, "{") || !strings.Contains(pp.Prompt, "}") {
		t.Errorf("positive prompt 丢失花括号: %q", pp.Prompt)
	}
	if !strings.Contains(pp.NegativePrompt, "{") || !strings.Contains(pp.NegativePrompt, "}") {
		t.Errorf("negative prompt 丢失花括号: %q", pp.NegativePrompt)
	}
}
