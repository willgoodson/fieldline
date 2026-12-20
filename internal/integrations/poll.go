package integrations

// Pull mode: an integration that checks a URL instead of waiting for messages. Many systems cannot send webhooks but
// can list their records over HTTP. Fieldline fetches the list on a schedule (or on "Check now"), turns each item into
// a message ({"type": ..., "data": <item>}) and runs it through the same mapping and message log as a pushed message,
// so dry runs, replay and the log work unchanged. Each item's message id (worked out by an expression, such as
// `item.id + ':' + item.updated_at`) de-duplicates it: an item whose id is already in the log is skipped, so a
// changed record needs an id that changes with it.
//
// Settings (stored in integrations.poll, without the credential):
//
//	{
//	  "url": "https://crm.example.com/api/orders?status=open",
//	  "intervalMinutes": 5,
//	  "format": "json",                       // json | csv (a header row, then one item per row)
//	  "itemsPath": "data.orders",             // JSON: where the list is; a path, or an expression over `response`
//	  "messageId": "item.id + ':' + item.updated_at",
//	  "type": "order.changed",                // the message type of every item, or
//	  "typeExpr": "item.status == 'cancelled' ? 'order.cancelled' : 'order.changed'",
//	  "headers": {"Accept": "application/json"},
//	  "auth": {"kind": "bearer"}              // bearer | basic (with "username"); the secret is sealed apart
//	}

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/netguard"
	"github.com/willgoodson/fieldline/internal/secrets"
	"github.com/willgoodson/fieldline/internal/transforms"
	"github.com/willgoodson/fieldline/internal/webhooks"
	"github.com/willgoodson/fieldline/internal/workflow"
)

const (
	// ModePush receives signed messages; ModePoll checks a URL.
	ModePush = "push"
	ModePoll = "poll"

	// PollMask is what the API shows in place of a stored credential. Sending it back keeps the stored value.
	PollMask = "********"

	defaultPollMinutes = 5
	maxPollMinutes     = 24 * 60
	pollTimeout        = 20 * time.Second
	// pollMaxBytes caps the response read; a bigger list should be filtered or paged by the source.
	pollMaxBytes = 5 << 20
	// pollMaxItems is the most new items one check processes; the rest wait for the next check.
	pollMaxItems = 500
	// pollLease is how long a check holds its integration; longer than any check takes.
	pollLease = 10 * time.Minute
	// maxBackoff caps the wait after repeated failed checks (unless the interval itself is longer).
	maxBackoff = 6 * time.Hour
	// previewItems is how many items a preview shows.
	previewItems = 20
)

// SealKey is the key poll credentials are encrypted with, derived from the server's token secret.
func SealKey(tokenSecret string) []byte {
	return secrets.DeriveKey(tokenSecret, "fieldline/integration-poll-auth/v1")
}

// pollSettings is integrations.poll.
type pollSettings struct {
	URL             string            `json:"url"`
	IntervalMinutes int               `json:"intervalMinutes"`
	Format          string            `json:"format"`
	ItemsPath       string            `json:"itemsPath,omitempty"`
	MessageID       string            `json:"messageId"`
	Type            string            `json:"type,omitempty"`
	TypeExpr        string            `json:"typeExpr,omitempty"`
	Headers         map[string]string `json:"headers,omitempty"`
	Auth            *pollAuthMeta     `json:"auth,omitempty"`
}

// pollAuthMeta is the non-secret part of the credential; the token or password is in poll_auth_sealed.
type pollAuthMeta struct {
	Kind     string `json:"kind"` // bearer | basic
	Username string `json:"username,omitempty"`
}

// PollInput is `poll` in PUT /integrations/{key} and in a preview. `auth` left out keeps the stored credential;
// null (or kind "none") removes it; a token or password of PollMask keeps the stored secret.
type PollInput struct {
	URL             string            `json:"url"`
	IntervalMinutes *int              `json:"intervalMinutes"`
	Format          string            `json:"format"`
	ItemsPath       string            `json:"itemsPath"`
	MessageID       string            `json:"messageId"`
	Type            string            `json:"type"`
	TypeExpr        string            `json:"typeExpr"`
	Headers         map[string]string `json:"headers"`
	Auth            json.RawMessage   `json:"auth"`
}

type pollAuthInput struct {
	Kind     string  `json:"kind"`
	Token    *string `json:"token"`
	Username *string `json:"username"`
	Password *string `json:"password"`
}

// PollAuthView is the credential as the API shows it: its kind, the username, and the secret masked.
type PollAuthView struct {
	Kind     string  `json:"kind"`
	Username *string `json:"username,omitempty"`
	Token    *string `json:"token,omitempty"`
	Password *string `json:"password,omitempty"`
}

// PollView is `poll` in the API: the settings, with the credential masked.
type PollView struct {
	URL             string            `json:"url"`
	IntervalMinutes int               `json:"intervalMinutes"`
	Format          string            `json:"format"`
	ItemsPath       string            `json:"itemsPath"`
	MessageID       string            `json:"messageId"`
	Type            string            `json:"type"`
	TypeExpr        string            `json:"typeExpr"`
	Headers         map[string]string `json:"headers"`
	Auth            *PollAuthView     `json:"auth"`
}

// PollCounts is what one check found and did.
type PollCounts struct {
	Fetched   int `json:"fetched"`
	New       int `json:"new"`
	Seen      int `json:"seen"`
	Processed int `json:"processed"`
	Ignored   int `json:"ignored"`
	Failed    int `json:"failed"`
	Skipped   int `json:"skipped"` // items whose id or type could not be worked out, or over the per-check limit
}

// PollStatusView is the state of a polling integration's checks.
type PollStatusView struct {
	LastAt   *string     `json:"lastAt"`
	Status   *string     `json:"status"` // ok | failed | null (never checked)
	Error    *string     `json:"error"`
	NextAt   *string     `json:"nextAt"`
	Failures int         `json:"failures"`
	Counts   *PollCounts `json:"counts"`
	Running  bool        `json:"running"`
}

func pollView(s *pollSettings) *PollView {
	if s == nil {
		return nil
	}
	v := &PollView{URL: s.URL, IntervalMinutes: s.IntervalMinutes, Format: s.Format, ItemsPath: s.ItemsPath, MessageID: s.MessageID,
		Type: s.Type, TypeExpr: s.TypeExpr, Headers: s.Headers}
	if v.Headers == nil {
		v.Headers = map[string]string{}
	}
	if s.Auth != nil {
		mask := PollMask
		a := &PollAuthView{Kind: s.Auth.Kind}
		if s.Auth.Kind == "basic" {
			u := s.Auth.Username
			a.Username, a.Password = &u, &mask
		} else {
			a.Token = &mask
		}
		v.Auth = a
	}
	return v
}

func pollStatusView(r *integrationRow) *PollStatusView {
	iso := func(t *time.Time) *string {
		if t == nil {
			return nil
		}
		s := httpx.ISOTime(*t)
		return &s
	}
	v := &PollStatusView{LastAt: iso(r.PollLastAt), Status: r.PollLastStatus, Error: r.PollLastError, NextAt: iso(r.PollNextAt), Failures: r.PollFailures,
		Running: r.PollLeaseUntil != nil && r.PollLeaseUntil.After(time.Now())}
	if len(r.PollLastCounts) > 0 {
		var c PollCounts
		if json.Unmarshal(r.PollLastCounts, &c) == nil {
			v.Counts = &c
		}
	}
	return v
}

func (r *integrationRow) pollSettings() *pollSettings {
	if len(r.Poll) == 0 || string(r.Poll) == "null" {
		return nil
	}
	var s pollSettings
	if json.Unmarshal(r.Poll, &s) != nil {
		return nil
	}
	return &s
}

// ---------------------------------------------------------------------------
// Settings: checking and compiling
// ---------------------------------------------------------------------------

var headerNameRe = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")

// headers Fieldline sets itself, or that would carry a credential outside the sealed store.
var reservedHeaders = map[string]string{
	"authorization":  "Use Add credentials for the Authorization header, so the secret is stored encrypted.",
	"host":           "Fieldline sets the Host header from the URL.",
	"content-length": "Fieldline sets this header itself.",
	"cookie":         "Cookies are credentials; use Add credentials instead.",
}

// compiledPoll is poll settings ready to run.
type compiledPoll struct {
	s         pollSettings
	itemsPath string           // a plain path into the response, or
	itemsExpr *transforms.Expr // an expression over `response`
	idExpr    *transforms.Expr
	typeExpr  *transforms.Expr
}

func compilePoll(s pollSettings) (*compiledPoll, []Problem) {
	c := &compiler{}
	cp := &compiledPoll{s: s}
	if strings.TrimSpace(s.URL) == "" {
		c.add("/poll/url", "Enter the URL to check.")
	} else if err := webhooks.CheckURL(s.URL); err != nil {
		if b, ok := netguard.AsBlocked(netguard.CheckURL(s.URL)); ok {
			c.add("/poll/url", "%s", b.Error())
		} else {
			c.add("/poll/url", "Enter a full URL that starts with https:// (or http://).")
		}
	}
	if s.IntervalMinutes < 1 {
		c.add("/poll/intervalMinutes", "Check at most once a minute: the interval must be at least 1 minute.")
	} else if s.IntervalMinutes > maxPollMinutes {
		c.add("/poll/intervalMinutes", "Check at least once a day: the interval can be at most %d minutes.", maxPollMinutes)
	}
	if s.Format != "json" && s.Format != "csv" {
		c.add("/poll/format", "Pick JSON or CSV as the response format.")
	}
	if p := strings.TrimSpace(s.ItemsPath); p != "" && s.Format == "json" {
		if pathRe.MatchString(p) {
			cp.itemsPath = p
		} else if e, err := transforms.CompileExpr(p, []string{"response"}); err != nil {
			c.add("/poll/itemsPath", "Items path: write a path such as data.orders, or an expression over response: %v", err)
		} else {
			cp.itemsExpr = e
		}
	}
	if strings.TrimSpace(s.MessageID) == "" {
		c.add("/poll/messageId", "Enter how to work out each item's message id, such as item.id, or item.id + ':' + item.updated_at.")
	} else if e, err := transforms.CompileExpr(s.MessageID, []string{"item"}); err != nil {
		c.add("/poll/messageId", "Message id: %v", err)
	} else {
		cp.idExpr = e
	}
	switch {
	case strings.TrimSpace(s.TypeExpr) != "":
		if e, err := transforms.CompileExpr(s.TypeExpr, []string{"item"}); err != nil {
			c.add("/poll/typeExpr", "Message type: %v", err)
		} else {
			cp.typeExpr = e
		}
	case strings.TrimSpace(s.Type) == "":
		c.add("/poll/type", "Enter the message type every item is handled as, such as order.changed.")
	}
	for name, value := range s.Headers {
		path := "/poll/headers/" + name
		if !headerNameRe.MatchString(name) {
			c.add(path, "'%s' is not a valid header name.", name)
		} else if why, ok := reservedHeaders[strings.ToLower(name)]; ok {
			c.add(path, "%s", why)
		} else if strings.ContainsAny(value, "\r\n") {
			c.add(path, "The value of %s must be on one line.", name)
		}
	}
	if s.Auth != nil {
		switch s.Auth.Kind {
		case "bearer":
		case "basic":
			if s.Auth.Username == "" {
				c.add("/poll/auth/username", "Enter the username.")
			} else if strings.Contains(s.Auth.Username, ":") {
				c.add("/poll/auth/username", "A Basic username can't contain a colon.")
			}
		default:
			c.add("/poll/auth/kind", "Pick a bearer token or a username and password.")
		}
	}
	if len(c.problems) > 0 {
		return nil, c.problems
	}
	return cp, nil
}

// sealedChange says what a save does to poll_auth_sealed.
type sealedChange struct {
	set   bool
	value *string
}

// resolvePoll merges a PollInput over the stored settings and credential: the new settings, what happens to the
// sealed secret, and any problems.
func resolvePoll(in *PollInput, stored *pollSettings, storedSealed *string, key []byte) (*pollSettings, sealedChange, []Problem) {
	s := &pollSettings{URL: strings.TrimSpace(in.URL), IntervalMinutes: defaultPollMinutes, Format: in.Format, ItemsPath: strings.TrimSpace(in.ItemsPath),
		MessageID: strings.TrimSpace(in.MessageID), Type: strings.TrimSpace(in.Type), TypeExpr: strings.TrimSpace(in.TypeExpr)}
	if in.IntervalMinutes != nil {
		s.IntervalMinutes = *in.IntervalMinutes
	}
	if s.Format == "" {
		s.Format = "json"
	}
	if s.Format == "csv" {
		s.ItemsPath = ""
	}
	if s.TypeExpr != "" {
		s.Type = ""
	}
	if len(in.Headers) > 0 {
		s.Headers = map[string]string{}
		for k, v := range in.Headers {
			if k = strings.TrimSpace(k); k != "" {
				s.Headers[k] = strings.TrimSpace(v)
			}
		}
	}
	var change sealedChange
	var problems []Problem
	switch raw := strings.TrimSpace(string(in.Auth)); {
	case raw == "":
		// Not given: keep what is stored.
		if stored != nil && stored.Auth != nil {
			a := *stored.Auth
			s.Auth = &a
		}
	case raw == "null":
		change = sealedChange{set: true}
	default:
		var a pollAuthInput
		if err := json.Unmarshal(in.Auth, &a); err != nil {
			problems = append(problems, Problem{"/poll/auth", "Credentials must be an object, such as {\"kind\": \"bearer\", \"token\": \"...\"}."})
			break
		}
		keep := func(kind, given string) bool {
			return (given == PollMask || given == "") && stored != nil && stored.Auth != nil && stored.Auth.Kind == kind && storedSealed != nil
		}
		seal := func(secret string) {
			v, err := secrets.Seal(key, secret)
			if err != nil {
				problems = append(problems, Problem{"/poll/auth", "The credential could not be stored: " + err.Error()})
				return
			}
			change = sealedChange{set: true, value: &v}
		}
		str := func(p *string) string {
			if p == nil {
				return ""
			}
			return *p
		}
		switch a.Kind {
		case "", "none":
			change = sealedChange{set: true}
		case "bearer":
			s.Auth = &pollAuthMeta{Kind: "bearer"}
			token := strings.TrimSpace(str(a.Token))
			switch {
			case keep("bearer", token):
			case token == "" || token == PollMask:
				problems = append(problems, Problem{"/poll/auth/token", "Enter the token."})
			default:
				seal(strings.TrimPrefix(token, "Bearer "))
			}
		case "basic":
			s.Auth = &pollAuthMeta{Kind: "basic", Username: strings.TrimSpace(str(a.Username))}
			pw := str(a.Password)
			switch {
			case keep("basic", pw):
			case pw == "" || pw == PollMask:
				problems = append(problems, Problem{"/poll/auth/password", "Enter the password."})
			default:
				seal(pw)
			}
		default:
			problems = append(problems, Problem{"/poll/auth/kind", "Pick a bearer token or a username and password."})
		}
	}
	if _, more := compilePoll(*s); more != nil {
		problems = append(problems, more...)
	}
	if problems != nil {
		return nil, sealedChange{}, problems
	}
	return s, change, nil
}

// invalidPoll is the answer to poll settings with problems.
func invalidPoll(problems []Problem) error {
	msg := problems[0].Message
	if len(problems) > 1 {
		msg = fmt.Sprintf("%s (and %d more)", msg, len(problems)-1)
	}
	return httpx.Unprocessable("invalid_poll", "The URL check settings are invalid: "+msg, map[string]any{"problems": problems})
}

// ---------------------------------------------------------------------------
// Fetching and reading items
// ---------------------------------------------------------------------------

// pollClient follows at most 3 redirects, to http(s) only. Every connection, each redirect's included, goes through
// netguard, so neither the URL nor a redirect reaches link-local, cloud metadata or reserved addresses (nor loopback
// and private networks with FIELDLINE_OUTBOUND_PRIVATE=block).
var pollClient = &http.Client{Transport: netguard.Transport(), CheckRedirect: netguard.CheckRedirect}

// readable is an error whose text is fit for the admin as is.
type readable struct{ msg string }

func (r *readable) Error() string { return r.msg }

func fail(format string, args ...any) error { return &readable{fmt.Sprintf(format, args...)} }

// source replaces the delivery wording ("the receiver") with the polling one.
func source(msg string) string {
	msg = strings.ReplaceAll(msg, "Could not reach the receiver", "Could not reach the URL")
	return strings.ReplaceAll(msg, "the receiver", "the source")
}

// fetch GETs the URL with the settings' headers and credential. Errors are readable.
func fetch(ctx context.Context, s *pollSettings, secret string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, pollTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
	if err != nil {
		return nil, fail("The URL cannot be used: %v", err)
	}
	if s.Format == "csv" {
		req.Header.Set("accept", "text/csv, text/plain;q=0.9, */*;q=0.5")
	} else {
		req.Header.Set("accept", "application/json, */*;q=0.5")
	}
	req.Header.Set("user-agent", "fieldline-integrations/1")
	for k, v := range s.Headers {
		req.Header.Set(k, v)
	}
	if s.Auth != nil {
		switch s.Auth.Kind {
		case "bearer":
			req.Header.Set("authorization", "Bearer "+secret)
		case "basic":
			req.SetBasicAuth(s.Auth.Username, secret)
		}
	}
	res, err := pollClient.Do(req)
	if err != nil {
		return nil, fail("%s", source(webhooks.DescribeError(err, pollTimeout)))
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, pollMaxBytes+1))
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		msg := webhooks.DescribeStatus(res.StatusCode, res.Header.Get("content-type"), body)
		switch res.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			msg += " (check the credentials)"
		}
		return nil, fail("%s", msg)
	}
	if err != nil {
		return nil, fail("The answer was cut off: %s", source(webhooks.DescribeError(err, pollTimeout)))
	}
	if len(body) > pollMaxBytes {
		return nil, fail("The answer is larger than %d MB. Ask the source for fewer items at a time (a filter or a page size in the URL).", pollMaxBytes>>20)
	}
	return body, nil
}

// extractItems reads the list of items from a response body.
func (cp *compiledPoll) extractItems(body []byte) ([]any, error) {
	body = bytes.TrimPrefix(body, []byte("\xef\xbb\xbf"))
	if cp.s.Format == "csv" {
		rows, err := parseCSV(body)
		if err != nil {
			return nil, err
		}
		out := make([]any, len(rows))
		for i, r := range rows {
			out[i] = r
		}
		return out, nil
	}
	var doc any
	if err := json.Unmarshal(body, &doc); err != nil {
		trimmed := strings.TrimSpace(string(body))
		if trimmed == "" {
			return nil, fail("The answer is empty, not JSON.")
		}
		if strings.HasPrefix(trimmed, "<") {
			return nil, fail("The answer is not JSON: it looks like an HTML page. Check the URL.")
		}
		var se *json.SyntaxError
		if errors.As(err, &se) {
			return nil, fail("The answer is not valid JSON (at byte %d): %v. Is the format CSV?", se.Offset, err)
		}
		return nil, fail("The answer is not valid JSON: %v", err)
	}
	var list any
	where := "The answer"
	switch {
	case cp.itemsExpr != nil:
		v, err := cp.itemsExpr.Eval(map[string]any{"response": doc})
		if err != nil {
			return nil, fail("Items path %s failed: %v", cp.s.ItemsPath, err)
		}
		list, where = v, "Items path "+cp.s.ItemsPath
	case cp.itemsPath != "":
		root, ok := doc.(map[string]any)
		path := cp.itemsPath
		if ok {
			if _, has := root["response"]; !has && strings.HasPrefix(path, "response.") {
				path = strings.TrimPrefix(path, "response.")
			}
		}
		v, found := workflow.GetPath(root, path)
		if !ok || !found {
			return nil, fail("Items path %s is not in the answer%s.", cp.s.ItemsPath, listsIn(doc))
		}
		list, where = v, "Items path "+cp.s.ItemsPath
	default:
		list = doc
	}
	switch l := list.(type) {
	case []any:
		return l, nil
	case nil:
		return []any{}, nil
	}
	hint := ""
	if where == "The answer" {
		hint = listsIn(doc)
		if hint == "" {
			hint = "; set Items path to where the list is"
		}
	}
	return nil, fail("%s is %s, not a list%s.", where, kindOf(list), hint)
}

// listsIn names the lists in a JSON answer, as a hint for the items path: "; lists found: data.orders, meta.links".
func listsIn(doc any) string {
	found := []string{}
	var walk func(v any, path string, depth int)
	walk = func(v any, path string, depth int) {
		m, ok := v.(map[string]any)
		if !ok || depth > 3 || len(found) >= 5 {
			return
		}
		for _, k := range sortedAnyKeys(m) {
			p := k
			if path != "" {
				p = path + "." + k
			}
			if _, isList := m[k].([]any); isList {
				found = append(found, p)
			} else {
				walk(m[k], p, depth+1)
			}
		}
	}
	walk(doc, "", 0)
	if len(found) == 0 {
		return ""
	}
	return "; lists found: " + strings.Join(found, ", ")
}

func sortedAnyKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// parseCSV reads CSV with a header row into one object per row, keyed by the header. The delimiter is a comma,
// semicolon or tab, whichever the header row uses most. Values are text.
func parseCSV(body []byte) ([]map[string]any, error) {
	if !utf8.Valid(body) {
		return nil, fail("The CSV is not UTF-8 text.")
	}
	text := strings.ReplaceAll(string(body), "\r\n", "\n")
	first, _, _ := strings.Cut(text, "\n")
	delim := ','
	best := strings.Count(first, ",")
	for _, d := range []rune{';', '\t'} {
		if n := strings.Count(first, string(d)); n > best {
			delim, best = d, n
		}
	}
	r := csv.NewReader(strings.NewReader(text))
	r.Comma = delim
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	records, err := r.ReadAll()
	if err != nil {
		var pe *csv.ParseError
		if errors.As(err, &pe) {
			return nil, fail("The CSV could not be read at line %d: %v", pe.StartLine, pe.Err)
		}
		return nil, fail("The CSV could not be read: %v", err)
	}
	if len(records) == 0 {
		return []map[string]any{}, nil
	}
	header := make([]string, len(records[0]))
	used := map[string]int{}
	for i, h := range records[0] {
		h = strings.TrimSpace(h)
		if h == "" {
			h = fmt.Sprintf("column%d", i+1)
		}
		if n := used[h]; n > 0 {
			used[h] = n + 1
			h = fmt.Sprintf("%s_%d", h, n+1)
		} else {
			used[h] = 1
		}
		header[i] = h
	}
	out := make([]map[string]any, 0, len(records)-1)
	for _, rec := range records[1:] {
		if len(rec) == 1 && strings.TrimSpace(rec[0]) == "" {
			continue
		}
		row := make(map[string]any, len(header))
		for i, h := range header {
			v := ""
			if i < len(rec) {
				v = rec[i]
			}
			row[h] = v
		}
		out = append(out, row)
	}
	return out, nil
}

// polledItem is one item as a message: its id, its type and its data, or why it can't be one.
type polledItem struct {
	Index     int
	MessageID string
	Type      string
	Data      map[string]any
	Error     string
}

func (p *polledItem) payload() map[string]any { return map[string]any{"type": p.Type, "data": p.Data} }

// toItems works out each item's message id and type. A list item that is not an object becomes {"value": item}.
func (cp *compiledPoll) toItems(list []any) []polledItem {
	out := make([]polledItem, len(list))
	for i, raw := range list {
		it := polledItem{Index: i}
		data, ok := raw.(map[string]any)
		if !ok {
			data = map[string]any{"value": raw}
		}
		it.Data = data
		env := map[string]any{"item": data}
		if id, err := cp.messageID(env); err != nil {
			it.Error = "message id: " + err.Error()
		} else {
			it.MessageID = id
		}
		if it.Error == "" {
			if cp.typeExpr == nil {
				it.Type = cp.s.Type
			} else if v, err := cp.typeExpr.Eval(env); err != nil {
				it.Error = "message type: " + err.Error()
			} else if s, ok := v.(string); !ok || strings.TrimSpace(s) == "" {
				it.Error = fmt.Sprintf("message type: gave %s, not text", kindOf(v))
			} else {
				it.Type = s
			}
		}
		out[i] = it
	}
	return out
}

func (cp *compiledPoll) messageID(env map[string]any) (string, error) {
	v, err := cp.idExpr.Eval(env)
	if err != nil {
		return "", err
	}
	var id string
	switch x := v.(type) {
	case string:
		id = strings.TrimSpace(x)
	case float64:
		id = strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		id = strconv.Itoa(x)
	default:
		return "", fmt.Errorf("gave %s, not text or a number", kindOf(v))
	}
	if id == "" {
		return "", errors.New("is empty for this item")
	}
	if len(id) > 500 {
		return "", errors.New("is longer than 500 characters")
	}
	return id, nil
}

// seenIDs returns which of the ids are already in the integration's message log.
func seenIDs(ctx context.Context, q db.Querier, key string, ids []string) (map[string]bool, error) {
	seen := map[string]bool{}
	if len(ids) == 0 {
		return seen, nil
	}
	rows, err := q.Query(ctx, "SELECT message_id FROM integration_messages WHERE integration = $1 AND message_id = ANY($2)", key, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		seen[id] = true
	}
	return seen, rows.Err()
}

// splitItems de-duplicates the items: those with a problem, those already in the log (or earlier in the same
// answer), and the new ones in answer order.
func splitItems(items []polledItem, seen map[string]bool) (fresh, already, broken []polledItem) {
	inAnswer := map[string]bool{}
	for _, it := range items {
		switch {
		case it.Error != "":
			broken = append(broken, it)
		case seen[it.MessageID] || inAnswer[it.MessageID]:
			already = append(already, it)
		default:
			inAnswer[it.MessageID] = true
			fresh = append(fresh, it)
		}
	}
	return
}

// ---------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------

// PollResult is what one check did.
type PollResult struct {
	Status string `json:"status"` // ok | failed
	// Error is a readable reason when the check failed, or a note about skipped items.
	Error    *string       `json:"error"`
	Counts   PollCounts    `json:"counts"`
	Messages []MessageView `json:"messages"` // the messages this check logged (at most 50)
	NextAt   string        `json:"nextAt"`
}

// pollDelay is the wait before the next check: the interval, doubled for each failed check in a row after the first,
// up to maxBackoff (or the interval, if that is longer).
func pollDelay(interval time.Duration, failures int) time.Duration {
	if failures <= 1 {
		return interval
	}
	d := time.Duration(float64(interval) * math.Pow(2, float64(min(failures-1, 16))))
	limit := max(maxBackoff, interval)
	return min(d, limit)
}

func (r *integrationRow) unsealedSecret(key []byte) (string, error) {
	if r.PollAuthSealed == nil {
		return "", nil
	}
	s, err := secrets.Unseal(key, *r.PollAuthSealed)
	if err != nil {
		return "", fail("The stored credential can't be read (was the server's token secret changed?). Enter it again.")
	}
	return s, nil
}

// fetchItems fetches the integration's URL and reads its items.
func fetchItems(ctx context.Context, cp *compiledPoll, secret string) ([]polledItem, error) {
	body, err := fetch(ctx, &cp.s, secret)
	if err != nil {
		return nil, err
	}
	list, err := cp.extractItems(body)
	if err != nil {
		return nil, err
	}
	return cp.toItems(list), nil
}

// check runs one check of a claimed integration and records the outcome. The returned error is only for failures
// of Fieldline itself (the database); the source's failures are recorded on the integration.
func check(ctx context.Context, pool *pgxpool.Pool, sealKey []byte, integ *integrationRow, requestID string) (*PollResult, error) {
	res := &PollResult{Status: "ok", Messages: []MessageView{}}
	var problem error
	note := ""
	func() {
		s := integ.pollSettings()
		if s == nil {
			problem = fail("The integration has no URL to check.")
			return
		}
		cp, problems := compilePoll(*s)
		if problems != nil {
			problem = fail("The URL check settings are invalid: %s", problems[0].Message)
			return
		}
		secret, err := integ.unsealedSecret(sealKey)
		if err != nil {
			problem = err
			return
		}
		items, err := fetchItems(ctx, cp, secret)
		if err != nil {
			problem = err
			return
		}
		res.Counts.Fetched = len(items)
		ids := []string{}
		for _, it := range items {
			if it.Error == "" {
				ids = append(ids, it.MessageID)
			}
		}
		seen, err := seenIDs(ctx, pool, integ.Key, ids)
		if err != nil {
			problem = err
			return
		}
		fresh, already, broken := splitItems(items, seen)
		res.Counts.Seen, res.Counts.Skipped = len(already), len(broken)
		if len(broken) > 0 {
			note = fmt.Sprintf("%d item%s skipped: item %d: %s", len(broken), plural(len(broken)), broken[0].Index+1, broken[0].Error)
		}
		if len(fresh) > pollMaxItems {
			res.Counts.Skipped += len(fresh) - pollMaxItems
			if note != "" {
				note += ". "
			}
			note += fmt.Sprintf("%d new items left for the next check (at most %d per check)", len(fresh)-pollMaxItems, pollMaxItems)
			fresh = fresh[:pollMaxItems]
		}
		res.Counts.New = len(fresh)
		for _, it := range fresh {
			if ctx.Err() != nil {
				problem = ctx.Err()
				return
			}
			m, err := run(ctx, pool, integ, it.MessageID, it.payload(), requestID)
			if err != nil {
				var he *httpx.Error
				if errors.As(err, &he) {
					problem = fail("Item %d could not be run: %s", it.Index+1, he.Title)
				} else {
					problem = err
				}
				return
			}
			switch m.Status {
			case "processed":
				res.Counts.Processed++
			case "ignored":
				res.Counts.Ignored++
			default:
				res.Counts.Failed++
			}
			if len(res.Messages) < 50 {
				res.Messages = append(res.Messages, messageView(m))
			}
		}
	}()
	if problem != nil && ctx.Err() != nil {
		// Shutting down (or the caller went away) mid-check: release the integration and check again soon, without
		// counting it as a failure. Items already run are in the log, so they are not run twice.
		wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if _, err := pool.Exec(wctx, "UPDATE integrations SET poll_lease_until = NULL, poll_next_at = now() WHERE key = $1 AND mode = 'poll'", integ.Key); err != nil {
			return nil, err
		}
		return nil, ctx.Err()
	}
	var errText *string
	failures := 0
	if problem != nil {
		var rd *readable
		if !errors.As(problem, &rd) && ctx.Err() == nil && !errors.Is(problem, context.Canceled) {
			// Our own failure: still record it on the integration, in words, and pass it up to be logged.
			msg := "Fieldline could not finish the check: " + problem.Error()
			errText = &msg
		} else {
			msg := problem.Error()
			errText = &msg
		}
		res.Status = "failed"
		failures = integ.PollFailures + 1
	} else if note != "" {
		errText = &note
	}
	if problem == nil && note != "" {
		res.Status = "failed"
	}
	res.Error = errText
	interval := time.Duration(defaultPollMinutes) * time.Minute
	if s := integ.pollSettings(); s != nil && s.IntervalMinutes >= 1 {
		interval = time.Duration(s.IntervalMinutes) * time.Minute
	}
	delay := pollDelay(interval, failures)
	counts, _ := json.Marshal(res.Counts)
	// A finished check writes into a fresh context, so a shutdown mid-check still releases the integration.
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var next time.Time
	if err := pool.QueryRow(wctx,
		`UPDATE integrations SET poll_lease_until = NULL, poll_last_at = now(), poll_last_status = $2, poll_last_error = $3, poll_last_counts = $4,
       poll_failures = $5, poll_next_at = CASE WHEN mode = 'poll' THEN now() + make_interval(secs => $6) END
     WHERE key = $1 RETURNING COALESCE(poll_next_at, now())`,
		integ.Key, res.Status, errText, string(counts), failures, delay.Seconds()).Scan(&next); err != nil {
		return nil, err
	}
	res.NextAt = httpx.ISOTime(next)
	if problem != nil {
		var rd *readable
		if !errors.As(problem, &rd) && !errors.Is(problem, context.Canceled) && !errors.Is(problem, context.DeadlineExceeded) {
			return res, problem
		}
	}
	return res, nil
}

func plural(n int) string {
	if n == 1 {
		return " was"
	}
	return "s were"
}

// PollNow checks a polling integration at once ("Check now"). Answers 409 when it is not a polling integration, is
// inactive, or a check is already running.
func PollNow(ctx context.Context, pool *pgxpool.Pool, sealKey []byte, key, requestID string) (*PollResult, error) {
	integ, err := getIntegration(ctx, pool, key)
	if err != nil {
		return nil, err
	}
	if integ.Mode != ModePoll {
		return nil, httpx.Conflict("not_polling", fmt.Sprintf("'%s' receives messages; it doesn't check a URL.", integ.Name))
	}
	if !integ.Active {
		return nil, httpx.Conflict("integration_inactive", fmt.Sprintf("integration '%s' is inactive", key))
	}
	claimed, err := scanIntegration(pool.QueryRow(ctx,
		`UPDATE integrations SET poll_lease_until = now() + make_interval(secs => $2)
     WHERE key = $1 AND mode = 'poll' AND active AND (poll_lease_until IS NULL OR poll_lease_until < now()) RETURNING `+integrationColumns,
		key, pollLease.Seconds()))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.Conflict("poll_running", "A check is already running. Try again in a moment.")
		}
		return nil, err
	}
	res, err := check(ctx, pool, sealKey, claimed, requestID)
	if err != nil {
		return nil, err
	}
	if err := describe(ctx, pool, claimed, res.Messages); err != nil {
		return nil, err
	}
	return res, nil
}

// PollDue checks the polling integrations that are due, one at a time, up to limit. Each is claimed with
// FOR UPDATE SKIP LOCKED and held by a lease while its check runs, so several servers never check one integration
// at once. Returns the number checked.
func PollDue(ctx context.Context, pool *pgxpool.Pool, sealKey []byte, log *slog.Logger, limit int) (int, error) {
	n := 0
	for n < limit && ctx.Err() == nil {
		integ, err := scanIntegration(pool.QueryRow(ctx,
			`UPDATE integrations SET poll_lease_until = now() + make_interval(secs => $1)
       WHERE key = (SELECT key FROM integrations
                    WHERE mode = 'poll' AND active AND poll_next_at <= now() AND (poll_lease_until IS NULL OR poll_lease_until < now())
                    ORDER BY poll_next_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING `+integrationColumns, pollLease.Seconds()))
		if err != nil {
			if db.IsNoRows(err) {
				return n, nil
			}
			return n, err
		}
		n++
		res, err := check(ctx, pool, sealKey, integ, "poll:"+integ.Key)
		if err != nil {
			if ctx.Err() == nil {
				log.Error("integration check failed", "integration", integ.Key, "err", err)
			}
			continue
		}
		if res.Status == "failed" && res.Error != nil {
			log.Warn("integration check failed", "integration", integ.Key, "error", *res.Error)
		}
	}
	return n, nil
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

// PollPreviewInput is the body of POST /integrations/{key}/poll-preview: draft settings (or the saved ones) and a
// draft mapping (or the saved one).
type PollPreviewInput struct {
	Poll   *PollInput      `json:"poll"`
	Config json.RawMessage `json:"config"`
}

// PreviewItem is one fetched item and what it would do.
type PreviewItem struct {
	Index     int            `json:"index"`
	MessageID *string        `json:"messageId"`
	Type      *string        `json:"type"`
	Seen      bool           `json:"seen"`
	Data      map[string]any `json:"data"`
	Error     *string        `json:"error"`
	DryRun    *DryRunResult  `json:"dryRun"`
}

// PollPreview is a fetch without saving: the first items, each with a dry run of the mapping unless it is already
// in the log.
type PollPreview struct {
	Error   *string       `json:"error"`
	Fetched int           `json:"fetched"`
	New     int           `json:"new"`
	Seen    int           `json:"seen"`
	Items   []PreviewItem `json:"items"`
}

// Preview fetches the URL once and shows what each item would do. Nothing is changed or logged.
func Preview(ctx context.Context, pool *pgxpool.Pool, sealKey []byte, key string, in PollPreviewInput, caller *httpx.Principal) (*PollPreview, error) {
	integ, err := scanIntegration(pool.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1", key))
	if err != nil && !db.IsNoRows(err) {
		return nil, err
	}
	var settings *pollSettings
	secret := ""
	if in.Poll != nil {
		var stored *pollSettings
		var storedSealed *string
		if integ != nil {
			stored, storedSealed = integ.pollSettings(), integ.PollAuthSealed
		}
		s, change, problems := resolvePoll(in.Poll, stored, storedSealed, sealKey)
		if problems != nil {
			return nil, invalidPoll(problems)
		}
		settings = s
		sealed := storedSealed
		if change.set {
			sealed = change.value
		}
		if sealed != nil {
			if secret, err = secrets.Unseal(sealKey, *sealed); err != nil {
				return nil, httpx.Unprocessable("invalid_poll", "The stored credential can't be read; enter it again.")
			}
		}
	} else {
		if integ == nil {
			return nil, httpx.NotFound(fmt.Sprintf("Integration '%s'", key))
		}
		if settings = integ.pollSettings(); settings == nil {
			return nil, httpx.Conflict("not_polling", fmt.Sprintf("'%s' has no URL to check.", integ.Name))
		}
		if secret, err = integ.unsealedSecret(sealKey); err != nil {
			return nil, httpx.Unprocessable("invalid_poll", err.Error())
		}
	}
	cp, problems := compilePoll(*settings)
	if problems != nil {
		return nil, invalidPoll(problems)
	}
	out := &PollPreview{Items: []PreviewItem{}}
	items, err := fetchItems(ctx, cp, secret)
	if err != nil {
		var rd *readable
		if !errors.As(err, &rd) {
			return nil, err
		}
		msg := err.Error()
		out.Error = &msg
		return out, nil
	}
	out.Fetched = len(items)
	ids := []string{}
	for _, it := range items {
		if it.Error == "" {
			ids = append(ids, it.MessageID)
		}
	}
	seen := map[string]bool{}
	if integ != nil {
		if seen, err = seenIDs(ctx, pool, key, ids); err != nil {
			return nil, err
		}
	}
	fresh, already, _ := splitItems(items, seen)
	out.New, out.Seen = len(fresh), len(already)
	isFresh := map[int]bool{}
	for _, it := range fresh {
		isFresh[it.Index] = true
	}
	for _, it := range items {
		if len(out.Items) >= previewItems {
			break
		}
		p := PreviewItem{Index: it.Index, Data: it.Data}
		if it.Error != "" {
			e := it.Error
			p.Error = &e
		} else {
			id, typ := it.MessageID, it.Type
			p.MessageID, p.Type, p.Seen = &id, &typ, !isFresh[it.Index]
			if !p.Seen {
				dr, err := DryRun(ctx, pool, key, DryRunInput{Message: it.payload(), Config: in.Config}, caller)
				if err != nil {
					return nil, err
				}
				p.DryRun = dr
			}
		}
		out.Items = append(out.Items, p)
	}
	return out, nil
}

// savePoll stores the mode and poll settings of an integration being saved. settings nil keeps the stored ones;
// reset schedules a check at once and clears the failure count (new settings, or switched to polling).
func savePoll(ctx context.Context, tx pgx.Tx, key, mode string, settings *pollSettings, sealed sealedChange, reset bool) (*integrationRow, error) {
	var pollJSON any
	if settings != nil {
		b, _ := json.Marshal(settings)
		pollJSON = string(b)
	}
	return scanIntegration(tx.QueryRow(ctx,
		`UPDATE integrations SET mode = $2,
       poll = COALESCE($3::jsonb, poll),
       poll_auth_sealed = CASE WHEN $4 THEN $5 ELSE poll_auth_sealed END,
       poll_next_at = CASE WHEN $2 = 'poll' THEN CASE WHEN $6 THEN now() ELSE COALESCE(poll_next_at, now()) END END,
       poll_failures = CASE WHEN $6 THEN 0 ELSE poll_failures END
     WHERE key = $1 RETURNING `+integrationColumns,
		key, mode, pollJSON, sealed.set, sealed.value, reset))
}
