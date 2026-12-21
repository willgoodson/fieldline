package integrations

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/willgoodson/fieldline/internal/secrets"
)

func mustCompile(t *testing.T, s pollSettings) *compiledPoll {
	t.Helper()
	if s.URL == "" {
		s.URL = "https://example.com/orders"
	}
	if s.IntervalMinutes == 0 {
		s.IntervalMinutes = 5
	}
	if s.Format == "" {
		s.Format = "json"
	}
	if s.MessageID == "" {
		s.MessageID = "item.id"
	}
	if s.Type == "" && s.TypeExpr == "" {
		s.Type = "order.changed"
	}
	cp, problems := compilePoll(s)
	if problems != nil {
		t.Fatalf("compile: %v", problems)
	}
	return cp
}

func TestExtractItemsJSON(t *testing.T) {
	body := []byte(`{"data": {"orders": [{"id": "A", "v": 1}, {"id": "B", "v": 2}]}, "meta": {"page": 1}}`)
	for _, path := range []string{"data.orders", "response.data.orders", "response.data.orders ?? []"} {
		items, err := mustCompile(t, pollSettings{ItemsPath: path}).extractItems(body)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if len(items) != 2 || items[1].(map[string]any)["id"] != "B" {
			t.Fatalf("%s: got %v", path, items)
		}
	}
	// A top-level list needs no path; a BOM is ignored.
	items, err := mustCompile(t, pollSettings{}).extractItems([]byte("\xef\xbb\xbf[{\"id\": 1}]"))
	if err != nil || len(items) != 1 {
		t.Fatalf("top-level list: %v %v", items, err)
	}
	// Mistakes come back in words, with a hint where the lists are.
	cases := []struct {
		path, body, want string
	}{
		{"", `{"data": {"orders": []}}`, "The answer is an object, not a list; lists found: data.orders."},
		{"data.order", `{"data": {"orders": []}}`, "Items path data.order is not in the answer; lists found: data.orders."},
		{"data", `{"data": {"orders": []}}`, "Items path data is an object, not a list."},
		{"", `<html><body>Sign in</body></html>`, "The answer is not JSON: it looks like an HTML page. Check the URL."},
		{"", ``, "The answer is empty, not JSON."},
	}
	for _, c := range cases {
		_, err := mustCompile(t, pollSettings{ItemsPath: c.path}).extractItems([]byte(c.body))
		if err == nil || err.Error() != c.want {
			t.Errorf("%q on %s: got %v, want %q", c.path, c.body, err, c.want)
		}
	}
	// null is an empty list.
	if items, err := mustCompile(t, pollSettings{ItemsPath: "data"}).extractItems([]byte(`{"data": null}`)); err != nil || len(items) != 0 {
		t.Fatalf("null: %v %v", items, err)
	}
}

func TestParseCSV(t *testing.T) {
	rows, err := parseCSV([]byte("\xef\xbb\xbfid,name,city\r\n1,\"Birch, Rd\",Austin\r\n2,Elm\r\n\r\n"))
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows: %v", rows)
	}
	// The BOM is stripped by extractItems, not here: the first header keeps it in this direct call.
	cp := mustCompile(t, pollSettings{Format: "csv"})
	items, err := cp.extractItems([]byte("\xef\xbb\xbfid,name,city\r\n1,\"Birch, Rd\",Austin\r\n2,Elm\r\n"))
	if err != nil {
		t.Fatal(err)
	}
	first := items[0].(map[string]any)
	if first["id"] != "1" || first["name"] != "Birch, Rd" || first["city"] != "Austin" {
		t.Fatalf("first row: %v", first)
	}
	if second := items[1].(map[string]any); second["city"] != "" {
		t.Fatalf("a short row fills in empty values: %v", second)
	}
	// Semicolons and tabs are detected from the header row; blank and repeated headers get names.
	rows, err = parseCSV([]byte("id;;id\nA;x;y\n"))
	if err != nil || rows[0]["id"] != "A" || rows[0]["column2"] != "x" || rows[0]["id_2"] != "y" {
		t.Fatalf("semicolons: %v %v", rows, err)
	}
	rows, err = parseCSV([]byte("id\tname\nA\tB\n"))
	if err != nil || rows[0]["name"] != "B" {
		t.Fatalf("tabs: %v %v", rows, err)
	}
	if rows, err := parseCSV([]byte("")); err != nil || len(rows) != 0 {
		t.Fatalf("empty: %v %v", rows, err)
	}
	if _, err := parseCSV([]byte("id\n\xff\xfe\n")); err == nil || !strings.Contains(err.Error(), "UTF-8") {
		t.Fatalf("binary: %v", err)
	}
}

func TestItemsIDsTypesAndDedup(t *testing.T) {
	cp := mustCompile(t, pollSettings{MessageID: "item.id + ':' + item.updated", TypeExpr: "item.status == 'cancelled' ? 'order.cancelled' : 'order.changed'"})
	list := []any{
		map[string]any{"id": "A", "updated": "1", "status": "open"},
		map[string]any{"id": "B", "updated": "1", "status": "cancelled"},
		map[string]any{"id": "A", "updated": "1", "status": "open"}, // repeated in the same answer
		map[string]any{"id": "C", "updated": "2", "status": "open"},
		map[string]any{"updated": "3"}, // no id: the expression fails
	}
	items := cp.toItems(list)
	if items[0].MessageID != "A:1" || items[0].Type != "order.changed" || items[1].Type != "order.cancelled" {
		t.Fatalf("items: %+v", items)
	}
	if items[4].Error == "" || !strings.HasPrefix(items[4].Error, "message id:") {
		t.Fatalf("missing id: %+v", items[4])
	}
	fresh, already, broken := splitItems(items, map[string]bool{"C:2": true})
	ids := func(list []polledItem) []string {
		out := []string{}
		for _, it := range list {
			out = append(out, it.MessageID)
		}
		return out
	}
	if got := strings.Join(ids(fresh), ","); got != "A:1,B:1" {
		t.Fatalf("fresh: %s", got)
	}
	if got := strings.Join(ids(already), ","); got != "A:1,C:2" {
		t.Fatalf("already: %s", got)
	}
	if len(broken) != 1 || broken[0].Index != 4 {
		t.Fatalf("broken: %+v", broken)
	}
	// Numbers make ids without a decimal point; a scalar item is wrapped as {value}.
	cp = mustCompile(t, pollSettings{MessageID: "item.id"})
	items = cp.toItems([]any{map[string]any{"id": float64(1234)}, "x"})
	if items[0].MessageID != "1234" {
		t.Fatalf("number id: %q", items[0].MessageID)
	}
	if items[1].Data["value"] != "x" || items[1].Error == "" {
		t.Fatalf("scalar: %+v", items[1])
	}
	p := items[0].payload()
	if p["type"] != "order.changed" || p["data"].(map[string]any)["id"] != float64(1234) {
		t.Fatalf("payload: %v", p)
	}
}

func TestCompilePollProblems(t *testing.T) {
	_, problems := compilePoll(pollSettings{URL: "ftp://x", IntervalMinutes: 0, Format: "xml", MessageID: "item.", Headers: map[string]string{"Authorization": "x", "bad name": "y"}})
	paths := map[string]bool{}
	for _, p := range problems {
		paths[p.Path] = true
	}
	for _, want := range []string{"/poll/url", "/poll/intervalMinutes", "/poll/format", "/poll/messageId", "/poll/type", "/poll/headers/Authorization", "/poll/headers/bad name"} {
		if !paths[want] {
			t.Errorf("no problem at %s: %v", want, problems)
		}
	}
}

func TestResolvePollKeepsAndMasksTheSecret(t *testing.T) {
	key := secrets.DeriveKey("test-secret-test-secret-test-secret-123", "x")
	in := &PollInput{URL: "https://example.com/x", MessageID: "item.id", Type: "t", Auth: json.RawMessage(`{"kind": "bearer", "token": "s3cret"}`)}
	s, change, problems := resolvePoll(in, nil, nil, key)
	if problems != nil || !change.set || change.value == nil {
		t.Fatalf("first save: %v %+v", problems, change)
	}
	if plain, _ := secrets.Unseal(key, *change.value); plain != "s3cret" {
		t.Fatalf("sealed: %q", plain)
	}
	if s.IntervalMinutes != defaultPollMinutes || s.Format != "json" {
		t.Fatalf("defaults: %+v", s)
	}
	b, _ := json.Marshal(pollView(s))
	if strings.Contains(string(b), "s3cret") || !strings.Contains(string(b), PollMask) {
		t.Fatalf("view: %s", b)
	}
	// The mask sent back keeps the stored secret; auth left out keeps it too; null removes it.
	in.Auth = json.RawMessage(`{"kind": "bearer", "token": "` + PollMask + `"}`)
	if _, change, problems := resolvePoll(in, s, change.value, key); problems != nil || change.set {
		t.Fatalf("mask: %v %+v", problems, change)
	}
	in.Auth = nil
	if s2, change, _ := resolvePoll(in, s, change.value, key); change.set || s2.Auth == nil || s2.Auth.Kind != "bearer" {
		t.Fatalf("left out: %+v %+v", s2, change)
	}
	in.Auth = json.RawMessage(`null`)
	if s2, change, _ := resolvePoll(in, s, change.value, key); !change.set || change.value != nil || s2.Auth != nil {
		t.Fatalf("null: %+v %+v", s2, change)
	}
	// Switching to Basic needs the password.
	in.Auth = json.RawMessage(`{"kind": "basic", "username": "svc", "password": "` + PollMask + `"}`)
	if _, _, problems := resolvePoll(in, s, change.value, key); len(problems) != 1 || problems[0].Path != "/poll/auth/password" {
		t.Fatalf("basic: %v", problems)
	}
}

func TestPollDelayBacksOff(t *testing.T) {
	five := 5 * time.Minute
	for failures, want := range map[int]time.Duration{0: five, 1: five, 2: 10 * time.Minute, 3: 20 * time.Minute, 20: maxBackoff} {
		if got := pollDelay(five, failures); got != want {
			t.Errorf("%d failures: %v, want %v", failures, got, want)
		}
	}
	if got := pollDelay(24*time.Hour, 5); got != 24*time.Hour {
		t.Errorf("a daily check waits a day at most: %v", got)
	}
}
