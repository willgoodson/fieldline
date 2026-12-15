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
		"stage": map[string]any{"name": "Scheduled"},
		"tags":  []any{"a", "b"},
		"count": float64(3),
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
	if len(Presets()) < 12 {
		t.Fatalf("want the chat, alerting, messaging, automation and developer presets, got %d", len(Presets()))
	}
	categories := map[string]bool{"chat": true, "alerting": true, "messaging": true, "email": true, "automation": true, "developer": true}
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
		if !categories[p.Category] {
			t.Errorf("preset %s: category %q", p.Key, p.Category)
		}
		// A template that reads {{ secret }} must ask for a credential, and a header credential must name its header.
		if c := p.Credentials; strings.Contains(string(p.TransformConfig), "{{ secret }}") && (c == nil || !c.Required) {
			t.Errorf("preset %s reads {{ secret }} but needs no credential", p.Key)
		} else if c != nil && (c.Label == "" || c.Type == "header" && c.Name == "" || c.Type == "basic" && c.UsernameLabel == "") {
			t.Errorf("preset %s: credentials %+v", p.Key, c)
		}
	}
	for _, gone := range []string{"zapier", "make", "n8n"} {
		if seen[gone] {
			t.Errorf("preset %s is merged into automation", gone)
		}
	}
}

func TestTemplateRefusesCredentialHeaders(t *testing.T) {
	for _, h := range []string{"Authorization", "authorization", "Proxy-Authorization"} {
		err := CheckTemplateConfig(map[string]any{"headers": map[string]any{h: "Bearer abc"}})
		if err == nil || !strings.Contains(err.Error(), "credentials (auth)") {
			t.Errorf("%s: %v", h, err)
		}
	}
	if err := CheckTemplateConfig(map[string]any{"headers": map[string]any{"X-Team": "ops"}}); err != nil {
		t.Error(err)
	}
	if err := CheckTemplateConfig(map[string]any{"headers": map[string]any{"Webhook-Signature": "x"}}); err == nil || !strings.Contains(err.Error(), "set by Fieldline") {
		t.Error(err)
	}
}

func TestFormats(t *testing.T) {
	for _, bad := range []map[string]any{
		{"format": "xml"},
		{"format": "form", "body": "{{ summary }}"},
		{"format": "text", "body": map[string]any{"a": "b"}},
	} {
		if err := CheckTemplateConfig(bad); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
	v := map[string]any{"summary": "WO-1 Drop: SLA breached & late", "secret": "s3cr3t", "job": map[string]any{"n": float64(2), "tags": []any{"a", "b"}}}

	// Form fields: key order, escaping, numbers as text, arrays repeated, null left out, objects as JSON.
	r, err := RenderTemplate(map[string]any{"format": "form", "body": map[string]any{
		"To": "+15551234567", "Body": "{{ summary }}", "N": "{{ job.n }}", "Tag": "{{ job.tags }}", "Gone": "{{ job.missing }}", "Job": "{{ job }}", "Key": "{{ secret }}",
	}}, v)
	if err != nil {
		t.Fatal(err)
	}
	b, ct, err := Encode(r)
	if err != nil {
		t.Fatal(err)
	}
	if ct != "application/x-www-form-urlencoded" {
		t.Error(ct)
	}
	want := "Body=WO-1+Drop%3A+SLA+breached+%26+late&Job=%7B%22n%22%3A2%2C%22tags%22%3A%5B%22a%22%2C%22b%22%5D%7D&Key=s3cr3t&N=2&Tag=a&Tag=b&To=%2B15551234567"
	if string(b) != want {
		t.Errorf("form body\n got %s\nwant %s", b, want)
	}

	// Text: as it is.
	r, _ = RenderTemplate(map[string]any{"format": "text", "body": "{{ summary }}"}, v)
	if b, ct, _ := Encode(r); string(b) != "WO-1 Drop: SLA breached & late" || ct != "text/plain; charset=utf-8" {
		t.Errorf("%s %s", b, ct)
	}
	r, _ = RenderTemplate(map[string]any{"format": "text"}, v)
	if b, _, _ := Encode(r); string(b) != "WO-1 Drop: SLA breached & late" {
		t.Errorf("default text body %q", b)
	}

	// JSON stays the default.
	r, _ = RenderTemplate(map[string]any{"body": map[string]any{"k": "{{ secret }}"}}, v)
	if b, ct, _ := Encode(r); string(b) != `{"k":"s3cr3t"}` || ct != "application/json" {
		t.Errorf("%s %s", b, ct)
	}
}
