package integrations

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/willgoodson/fieldline/internal/httpx"
)

func TestPresetsCompile(t *testing.T) {
	keys := []string{}
	for _, p := range Presets() {
		keys = append(keys, p.Key)
		if problems := ValidateConfig(p.Config); problems != nil {
			t.Errorf("%s: %v", p.Key, problems)
		}
		if !strings.Contains(string(p.Config), `"preset":"`+p.Key+`"`) {
			t.Errorf("%s: config does not name its preset", p.Key)
		}
	}
	if strings.Join(keys, ",") != "bss,onecall,gis" {
		t.Fatalf("presets %v", keys)
	}
}

func problemsOf(t *testing.T, cfg string) []Problem {
	t.Helper()
	return ValidateConfig(json.RawMessage(cfg))
}

func TestValidationNamesThePlaceAndTheFix(t *testing.T) {
	cases := []struct{ cfg, path, msg string }{
		{`[]`, "/", "config must be an object"},
		{`{"messages": [], "extra": 1}`, "/extra", "unknown setting 'extra'"},
		{`{"messages": [{"type": "a", "steps": []}]}`, "/messages/0/steps", "Message 'a': add at least one step"},
		{`{"messages": [{"type": "a", "steps": [{"op": "explode"}]}]}`, "/messages/0/steps/0/op", "unknown operation 'explode' (use upsertJob, findJob"},
		{`{"messages": [{"type": "a", "steps": [{"op": "addNote", "text": "'hi'"}]}]}`, "/messages/0/steps/0/op", "step 1 (Add note): needs a job"},
		{`{"messages": [{"type": "a", "steps": [{"op": "findJob", "by": "number", "number": "dta.n"}]}]}`, "/messages/0/steps/0/number", "number: unknown name dta (at 1:1)"},
		{`{"messages": [{"type": "a", "steps": [{"op": "findJob", "by": "number"}]}]}`, "/messages/0/steps/0/number", "give the job number"},
		{`{"messages": [{"type": "a", "steps": [{"op": "findJob", "by": "phone"}]}]}`, "/messages/0/steps/0/by", "'by' must be one of externalRef, number"},
		{`{"messages": [{"type": "a", "steps": [{"op": "findJob", "by": "number", "number": "data.n", "tilte": "x"}]}]}`, "/messages/0/steps/0/tilte", "'tilte' is not a setting of this operation"},
		{`{"messages": [{"type": "a", "steps": [{"op": "upsertJob", "externalId": "data.id", "jobType": "'x'", "set": {"description": "data.d"}}]}]}`, "/messages/0/steps/0/set/title", "set a title"},
		{`{"messages": [{"type": "a", "steps": [{"op": "upsertJob", "externalId": "data.id", "jobType": "'x'", "set": {"title": "'t'", "colour": "'red'"}}]}]}`, "/messages/0/steps/0/set/colour", "'colour' can't be set here"},
		{`{"messages": [{"type": "a", "steps": [{"op": "stop"}]}, {"type": "a", "steps": [{"op": "stop"}]}]}`, "/messages/1/type", "defined twice"},
		{`{"messages": [{"type": "a", "let": [{"name": "data", "value": "1"}], "steps": [{"op": "stop"}]}]}`, "/messages/0/let/0/name", "the name 'data' is already used"},
		{`{"messages": [{"type": "a", "fields": [{"path": "x", "type": "date"}], "steps": [{"op": "stop"}]}]}`, "/messages/0/fields/0/type", "type must be one of string"},
		{`{"messages": [{"type": "a", "steps": [{"op": "stop", "result": {"n": "later"}}, {"op": "findJob", "by": "number", "number": "'1'", "as": "later"}]}]}`, "/messages/0/steps/0/result/n", "unknown name later"},
		{`{"messages": [{"type": "a", "steps": [{"op": "stop", "reason": {"x": 1}}]}]}`, "/messages/0/steps/0/reason", "must be an expression in a string"},
	}
	for _, c := range cases {
		problems := problemsOf(t, c.cfg)
		found := false
		for _, p := range problems {
			if p.Path == c.path && strings.Contains(p.Message, c.msg) {
				found = true
			}
		}
		if !found {
			t.Errorf("%s\n  want %s: %q\n  got %v", c.cfg, c.path, c.msg, problems)
		}
	}
	if p := problemsOf(t, `{"settings": {"a": 1}, "messages": [{"type": "a", "let": [{"name": "n", "value": "settings.a + 1"}], "steps": [{"op": "stop", "reason": "string(n)"}]}]}`); p != nil {
		t.Errorf("valid config refused: %v", p)
	}
}

// run runs a payload through a config without a database: only steps that do not touch jobs.
func runNoDB(t *testing.T, cfg string, payload string) (*engine, *Outcome, error) {
	t.Helper()
	c, problems := compileConfig(json.RawMessage(cfg))
	if problems != nil {
		t.Fatalf("%v", problems)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(payload), &m); err != nil {
		t.Fatal(err)
	}
	e := &engine{key: "crm", messageID: "m1", cfg: c, dry: true}
	out, err := e.run(m)
	return e, out, err
}

func code(err error) string {
	var he *httpx.Error
	if errors.As(err, &he) {
		return he.Code + ": " + he.Title
	}
	return ""
}

func TestBSSPresetIgnoresOrdersThatAreNotFieldWork(t *testing.T) {
	cfg := string(findPreset("bss").Config)
	e, out, err := runNoDB(t, cfg, `{"type": "service_order.created", "data": {"orderId": "SO-2", "orderType": "plan_change", "address": {"line1": "1 Oak"}}}`)
	if err != nil || out.Status != "ignored" || out.Result["reason"] != "order type 'plan_change' is not field work" {
		t.Fatalf("%v %+v", err, out)
	}
	if e.Values["jobType"] != nil || e.Values["title"] != "plan_change – 1 Oak" {
		t.Errorf("values %v", e.Values)
	}
	if len(e.reports) != 1 || e.reports[0].Status != "stopped" || e.reports[0].Op != "stop" {
		t.Errorf("reports %+v", e.reports)
	}
}

func TestExpectedFieldsAreCheckedFirst(t *testing.T) {
	cfg := string(findPreset("bss").Config)
	for payload, want := range map[string]string{
		`{"type": "service_order.created", "data": {"orderType": "install"}}`:                                     "invalid_message: data.orderId is required",
		`{"type": "service_order.created", "data": {"orderId": " ", "orderType": "install"}}`:                     "invalid_message: data.orderId must be a non-empty string",
		`{"type": "service_order.created", "data": {"orderId": "1", "orderType": "install", "address": "1 Oak"}}`: "invalid_message: data.address must be an object",
		`{"type": "service_order.created"}`:                                                                       "invalid_message: message needs an object `data`",
		`{"data": {}}`:                                                                                            "invalid_message: message needs a string `type`",
	} {
		_, _, err := runNoDB(t, cfg, payload)
		if code(err) != want {
			t.Errorf("%s: got %v, want %s", payload, err, want)
		}
	}
	_, out, err := runNoDB(t, cfg, `{"type": "service_order.moved", "data": {}}`)
	if err != nil || out.Status != "ignored" || out.Result["reason"] != "unhandled message type 'service_order.moved'" {
		t.Errorf("%v %+v", err, out)
	}
}

func TestEnvelopeLetsAndResults(t *testing.T) {
	cfg := `{
	  "envelope": {"type": "message.event.kind", "data": "message.event.body"},
	  "settings": {"labels": {"a": "Alpha"}},
	  "messages": [{
	    "type": "thing.done",
	    "let": [{"name": "label", "value": "settings.labels[data.kind] ?? 'Other'"}, {"name": "shout", "value": "upper(label)"}],
	    "steps": [
	      {"op": "stop", "when": "data.skip == true", "reason": "'skipped by sender'"},
	      {"op": "stop", "status": "processed", "result": {"label": "shout", "missing": "data.nope"}}
	    ]
	  }]
	}`
	_, out, err := runNoDB(t, cfg, `{"event": {"kind": "thing.done", "body": {"kind": "a"}}}`)
	if err != nil || out.Status != "processed" || out.Result["label"] != "ALPHA" {
		t.Fatalf("%v %+v", err, out)
	}
	if _, has := out.Result["missing"]; has {
		t.Error("null result entries should be left out")
	}
	_, out, _ = runNoDB(t, cfg, `{"event": {"kind": "thing.done", "body": {"kind": "a", "skip": true}}}`)
	if out.Status != "ignored" || out.Result["reason"] != "skipped by sender" {
		t.Errorf("%+v", out)
	}
	// A formula that fails on this message fails the message, saying where.
	bad := strings.Replace(cfg, "upper(label)", "label.x", 1)
	_, _, err = runNoDB(t, bad, `{"event": {"kind": "thing.done", "body": {"kind": "a"}}}`)
	if c := code(err); !strings.HasPrefix(c, "mapping_failed: value 'shout': cannot fetch x from string") {
		t.Errorf("got %q", c)
	}
}

func TestResolveConfigKeepsOldAdapterKeys(t *testing.T) {
	cfg, err := resolveConfig(PutInput{Adapter: "bss", Config: json.RawMessage(`{"customFields": {"installMethod": "install_method"}}`)}, true)
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Preset   string         `json:"preset"`
		Settings map[string]any `json:"settings"`
		Messages []any          `json:"messages"`
	}
	_ = json.Unmarshal(cfg, &m)
	if m.Preset != "bss" || len(m.Messages) != 3 || m.Settings["system"] != "bss" || len(m.Settings["customFields"].(map[string]any)) != 1 {
		t.Errorf("%s", cfg)
	}
	if cfg, _ := resolveConfig(PutInput{Adapter: "gis"}, false); cfg != nil {
		t.Errorf("an update without config keeps the stored one, got %s", cfg)
	}
	if _, err := resolveConfig(PutInput{Adapter: "nope"}, true); !strings.Contains(code(err), "known: generic, bss, onecall, gis") {
		t.Errorf("%v", err)
	}
}
