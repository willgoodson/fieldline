package transforms

import (
	"encoding/json"
	"strings"
	"testing"
)

var vars = map[string]any{
	"summary": "WO-000001 Drop install: Moved to Scheduled",
	"link":    "",
	"job": map[string]any{
		"number": "WO-000001", "title": "Drop install", "priority": "high",
		"stage":  map[string]any{"name": "Scheduled"},
		"tags":   []any{"a", "b"},
		"count":  float64(3),
	},
}

func TestRenderString(t *testing.T) {
	cases := []struct{ in, want string }{
		{"plain", "plain"},
		{"{{ job.number }}", "WO-000001"},
		{"#{{job.number}} {{ job.title | upper }}", "#WO-000001 DROP INSTALL"},
		{"{{ job.missing | default: \"none\" }}", "none"},
		{"{{ job.stage.name | lower }}", "scheduled"},
		{"{{ job.tags.1 }}", "b"},
		{"x{{ job.tags }}", `x["a","b"]`},
		{"{{ link | prefix: \"\\n<\" | suffix: \">\" }}end", "end"},
		{"{{ job.title | prefix: \"[\" | suffix: \"]\" }}", "[Drop install]"},
		{"{{ summary | truncate: 9 }}", "WO-00000…"},
		{"{{ \"literal\" }}", "literal"},
		{"{{ job.count }} jobs", "3 jobs"},
	}
	for _, c := range cases {
		got, err := RenderText(c.in, vars)
		if err != nil || got != c.want {
			t.Errorf("RenderText(%q) = %q, %v; want %q", c.in, got, err, c.want)
		}
	}
}

func TestRenderKeepsTypes(t *testing.T) {
	v, err := RenderValue(map[string]any{"n": "{{ job.count }}", "job": "{{ job.stage }}", "s": "n={{ job.count }}", "list": []any{"{{ job.priority }}", true}}, vars)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := Marshal(v)
	want := `{"job":{"name":"Scheduled"},"list":["high",true],"n":3,"s":"n=3"}`
	if string(b) != want {
		t.Fatalf("got %s want %s", b, want)
	}
}

func TestRenderErrors(t *testing.T) {
	for _, in := range []string{"{{ job.number ", "{{ job.number | shout }}", "{{ job number }}", "{{ x | truncate }}", "{{ x | default: bare }}"} {
		if _, err := RenderText(in, vars); err == nil {
			t.Errorf("RenderText(%q): want an error", in)
		}
	}
}

func TestCheckTemplateConfig(t *testing.T) {
	if err := CheckTemplateConfig(map[string]any{"headers": map[string]any{"webhook-signature": "x"}}); err == nil {
		t.Error("a template must not replace the signature")
	}
	if err := CheckTemplateConfig(map[string]any{"subject": 3.0}); err == nil {
		t.Error("subject must be text")
	}
	if err := CheckTemplateConfig(map[string]any{"body": map[string]any{"a": "{{ bad | nope }}"}}); err == nil {
		t.Error("unknown filter must be refused")
	}
	if err := CheckTemplateConfig(map[string]any{"headers": map[string]any{"X-Token": "{{ config.token }}"}}); err != nil {
		t.Error(err)
	}
}

func TestDefaultsAndSummary(t *testing.T) {
	r, err := RenderTemplate(map[string]any{}, vars)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := Marshal(r.Body)
	if string(b) != `{"text":"WO-000001 Drop install: Moved to Scheduled"}` {
		t.Errorf("default body %s", b)
	}
	if r.Subject != "[Fieldline] WO-000001 Drop install: Moved to Scheduled" || !strings.HasPrefix(r.Text, "WO-000001") {
		t.Errorf("default email %q %q", r.Subject, r.Text)
	}
	job := map[string]any{"number": "WO-1", "title": "T", "stage": map[string]any{"name": "Review"}}
	if s := Summary("job.stage_changed", map[string]any{}, job); s != "WO-1 T: Moved to Review" {
		t.Error(s)
	}
	if s := Summary("hold.added", map[string]any{"hold": map[string]any{"type": "locate_pending"}}, job); s != "WO-1 T: On hold: locate pending" {
		t.Error(s)
	}
	if s := Summary("usage.approved", map[string]any{}, nil); s != "Usage approved" {
		t.Error(s)
	}
	if s := Summary("job.notified", map[string]any{"message": "Call me"}, job); s != "Call me" {
		t.Error(s)
	}
}

// Every preset must be a valid template, and render with an empty context (no job, no link).
func TestPresets(t *testing.T) {
	if len(Presets()) < 8 {
		t.Fatalf("want the chat and automation presets, got %d", len(Presets()))
	}
	seen := map[string]bool{}
	for _, p := range Presets() {
		if seen[p.Key] || p.Name == "" || p.URLHint == "" || p.Transform != TemplateKey {
			t.Errorf("preset %+v", p)
		}
		seen[p.Key] = true
		cfg := map[string]any{}
		if err := json.Unmarshal(p.TransformConfig, &cfg); err != nil {
			t.Fatal(p.Key, err)
		}
		if err := CheckTemplateConfig(cfg); err != nil {
			t.Errorf("preset %s: %v", p.Key, err)
		}
		if _, err := RenderTemplate(cfg, vars); err != nil {
			t.Errorf("preset %s: %v", p.Key, err)
		}
	}
}
