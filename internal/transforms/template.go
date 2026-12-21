package transforms

// The `template.v1` transform builds a payload from data, not code: its config holds a JSON body whose strings may
// contain {{ expressions }}, plus optional extra HTTP headers and a body format (JSON, form fields or text). Chat and automation presets (presets.json) and email
// subjects and bodies all use it, so one small language covers every outbound shape.
//
// An expression is a dotted path into the context, then optional filters: {{ job.number }},
// {{ job.address.city | default: "unknown" }}, {{ link | prefix: "\n" }}. A string that is exactly one expression
// keeps the value's JSON type ("{{ job }}" is the whole job object); anything else is text.
//
// The context: event (id, type, subject, time, sequence), actor, data (the event's data), job (the job as
// GET /jobs/{id} shows it now, or null), summary (one plain line describing the event), address (the job's address
// on one line), link (the job's page, when a base URL is known), config (the transform config itself) and secret (the
// destination's secret credential, for an API that wants it in the body; masked wherever a payload is shown).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// TemplateKey is the data-driven transform.
const TemplateKey = "template.v1"

var (
	baseMu  sync.RWMutex
	baseURL string
)

// SetBaseURL sets the server's public address (FIELDLINE_PUBLIC_URL), used for job links when a template's config
// has no baseUrl of its own.
func SetBaseURL(u string) {
	baseMu.Lock()
	baseURL = strings.TrimRight(u, "/")
	baseMu.Unlock()
}

func defaultBaseURL() string {
	baseMu.RLock()
	defer baseMu.RUnlock()
	return baseURL
}

// Context builds the values a template can read for one event.
func Context(ctx context.Context, q db.Querier, e events.Row, config map[string]any) map[string]any {
	data := eventData(e)
	var actor any
	_ = json.Unmarshal(e.Actor, &actor)
	var subject any
	if e.Subject != nil {
		subject = *e.Subject
	}
	out := map[string]any{
		"event": map[string]any{"id": e.ID, "type": e.Type, "subject": subject, "time": httpx.ISOTime(e.OccurredAt), "sequence": e.Seq},
		"actor": actor, "data": data, "job": nil, "address": "", "link": "", "config": config,
	}
	job := currentJob(ctx, q, e)
	if job == nil {
		// A test or a preview may carry the job in its data.
		if j, ok := data["job"].(map[string]any); ok {
			out["job"] = j
		}
	} else {
		var jm map[string]any
		b, _ := json.Marshal(job)
		_ = json.Unmarshal(b, &jm)
		out["job"] = jm
		out["address"] = jobs.AddressLine(job.Address)
	}
	if j, ok := out["job"].(map[string]any); ok {
		base, _ := config["baseUrl"].(string)
		if base == "" {
			base = defaultBaseURL()
		}
		if id, _ := j["id"].(string); id != "" && base != "" {
			out["link"] = strings.TrimRight(base, "/") + "/workorders/#job=" + id
		}
	}
	out["summary"] = Summary(e.Type, data, out["job"])
	return out
}

// what each common event says, after the job's number and title.
var eventWords = map[string]string{
	"job.created": "New job", "job.updated": "Job updated", "job.assigned": "Assigned", "job.stage_changed": "Moved to {stage}",
	"job.completed": "Completed", "job.cancelled": "Cancelled", "job.sla_breached": "SLA breached in {stage}",
	"job.sent": "Sent", "job.notified": "Notification", "hold.added": "On hold", "hold.cleared": "Hold cleared",
	"task.created": "Task added", "task.completed": "Task done", "assignment.created": "Crew booked",
	"assignment.updated": "Booking changed", "form.submitted": "Form submitted", "attachment.added": "File added",
}

// Summary is one plain line for an event: the workflow's own message when there is one, else what happened and to
// which job ("WO-000123 Drop install: Moved to Scheduled").
func Summary(typ string, data map[string]any, job any) string {
	if m, ok := data["message"].(string); ok && m != "" {
		return m
	}
	words, ok := eventWords[typ]
	if !ok {
		words = typ
		if i := strings.IndexByte(typ, '.'); i >= 0 {
			words = typ[:i] + " " + typ[i+1:]
		}
		words = strings.ReplaceAll(words, "_", " ")
		words = strings.ToUpper(words[:1]) + words[1:]
	}
	j, _ := job.(map[string]any)
	stage := ""
	if s, ok := j["stage"].(map[string]any); ok {
		stage, _ = s["name"].(string)
	}
	if stage == "" {
		words = strings.ReplaceAll(strings.ReplaceAll(words, " to {stage}", ""), " in {stage}", "")
	}
	words = strings.ReplaceAll(words, "{stage}", stage)
	if h, ok := data["hold"].(map[string]any); ok && typ == "hold.added" {
		if t, _ := h["type"].(string); t != "" {
			words += ": " + strings.ReplaceAll(t, "_", " ")
		}
	}
	if j == nil {
		return words
	}
	num, _ := j["number"].(string)
	title, _ := j["title"].(string)
	return strings.TrimSpace(num+" "+title) + ": " + words
}

// --- the expression language -------------------------------------------------------------------------------------

// RenderValue renders a template value: strings are expanded, objects and arrays recursively, other values kept.
func RenderValue(tpl any, vars map[string]any) (any, error) {
	switch t := tpl.(type) {
	case string:
		return RenderString(t, vars, true)
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out := make(Obj, 0, len(t))
		for _, k := range keys {
			v, err := RenderValue(t[k], vars)
			if err != nil {
				return nil, err
			}
			out = append(out, KV{k, v})
		}
		return out, nil
	case []any:
		out := make([]any, len(t))
		for i, x := range t {
			v, err := RenderValue(x, vars)
			if err != nil {
				return nil, err
			}
			out[i] = v
		}
		return out, nil
	}
	return tpl, nil
}

// RenderText expands every expression in s as text.
func RenderText(s string, vars map[string]any) (string, error) {
	v, err := RenderString(s, vars, false)
	if err != nil {
		return "", err
	}
	return v.(string), nil
}

// RenderString expands s. With keepType, a string that is exactly one expression returns the raw value.
func RenderString(s string, vars map[string]any, keepType bool) (any, error) {
	if !strings.Contains(s, "{{") {
		return s, nil
	}
	if keepType {
		t := strings.TrimSpace(s)
		if strings.HasPrefix(t, "{{") && strings.HasSuffix(t, "}}") && strings.Count(t, "{{") == 1 {
			return evalExpr(t[2:len(t)-2], vars)
		}
	}
	var b strings.Builder
	rest := s
	for {
		i := strings.Index(rest, "{{")
		if i < 0 {
			b.WriteString(rest)
			break
		}
		j := strings.Index(rest[i:], "}}")
		if j < 0 {
			return nil, fmt.Errorf("template: unclosed {{ in %q", s)
		}
		b.WriteString(rest[:i])
		v, err := evalExpr(rest[i+2:i+j], vars)
		if err != nil {
			return nil, err
		}
		b.WriteString(Text(v))
		rest = rest[i+j+2:]
	}
	return b.String(), nil
}

// Text is how a value reads inside text: strings as they are, null as nothing, objects and arrays as JSON.
func Text(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case bool:
		return strconv.FormatBool(t)
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64)
	case int:
		return strconv.Itoa(t)
	case int64:
		return strconv.FormatInt(t, 10)
	case json.Number:
		return t.String()
	}
	b, err := Marshal(v)
	if err != nil {
		return ""
	}
	return string(b)
}

// splitTop splits on sep outside double-quoted strings.
func splitTop(s string, sep byte) []string {
	var parts []string
	inQ, esc, start := false, false, 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case esc:
			esc = false
		case c == '\\' && inQ:
			esc = true
		case c == '"':
			inQ = !inQ
		case c == sep && !inQ:
			parts = append(parts, s[start:i])
			start = i + 1
		}
	}
	return append(parts, s[start:])
}

// literal reads a quoted string ("\n" escapes as JSON) or a number.
func literal(s string) (any, bool) {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, `"`) {
		// A template inside JSON has its escapes decoded already, so a "\n" may arrive as a real line break.
		s = strings.NewReplacer("\n", `\n`, "\r", `\r`, "\t", `\t`).Replace(s)
		var out string
		if err := json.Unmarshal([]byte(s), &out); err == nil {
			return out, true
		}
		return nil, false
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return f, true
	}
	return nil, false
}

func lookup(path string, vars map[string]any) any {
	var cur any = vars
	for _, seg := range strings.Split(path, ".") {
		switch c := cur.(type) {
		case map[string]any:
			cur = c[seg]
		case Obj:
			cur = nil
			for _, kv := range c {
				if kv.K == seg {
					cur = kv.V
				}
			}
		case []any:
			i, err := strconv.Atoi(seg)
			if err != nil || i < 0 || i >= len(c) {
				return nil
			}
			cur = c[i]
		default:
			return nil
		}
	}
	return cur
}

func isPath(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !(r == '.' || r == '_' || r == '-' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') {
			return false
		}
	}
	return true
}

func empty(v any) bool {
	if v == nil {
		return true
	}
	s, ok := v.(string)
	return ok && s == ""
}

func evalExpr(expr string, vars map[string]any) (any, error) {
	parts := splitTop(expr, '|')
	head := strings.TrimSpace(parts[0])
	var v any
	if lit, ok := literal(head); ok {
		v = lit
	} else if isPath(head) {
		v = lookup(head, vars)
	} else {
		return nil, fmt.Errorf("template: %q is not a path like job.number or a \"quoted\" text", head)
	}
	for _, f := range parts[1:] {
		name, argText, hasArg := strings.Cut(f, ":")
		name = strings.TrimSpace(name)
		var arg any
		if hasArg {
			a, ok := literal(argText)
			if !ok {
				return nil, fmt.Errorf("template: filter %s needs a \"quoted\" text or a number", name)
			}
			arg = a
		}
		var err error
		if v, err = applyFilter(name, v, arg); err != nil {
			return nil, err
		}
	}
	return v, nil
}

// Filters lists the filters, for errors and the docs.
const Filters = "default, upper, lower, json, truncate, prefix, suffix, date"

func applyFilter(name string, v, arg any) (any, error) {
	switch name {
	case "default":
		if empty(v) {
			return arg, nil
		}
		return v, nil
	case "upper":
		return strings.ToUpper(Text(v)), nil
	case "lower":
		return strings.ToLower(Text(v)), nil
	case "json":
		return Text(v), nil
	case "truncate":
		n, ok := arg.(float64)
		if !ok || n < 1 {
			return nil, fmt.Errorf("template: truncate needs a length, like truncate: 140")
		}
		s := Text(v)
		if utf8.RuneCountInString(s) <= int(n) {
			return s, nil
		}
		r := []rune(s)
		return string(r[:int(n)-1]) + "…", nil
	case "prefix", "suffix":
		if empty(v) {
			return "", nil
		}
		a, _ := arg.(string)
		if name == "prefix" {
			return a + Text(v), nil
		}
		return Text(v) + a, nil
	case "date":
		s := Text(v)
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			return s, nil
		}
		return t.UTC().Format("2 Jan 2006 15:04 UTC"), nil
	}
	return nil, fmt.Errorf("template: unknown filter %q; known: %s", name, Filters)
}

// --- the transform -----------------------------------------------------------------------------------------------

// Rendered is a template's output for one event.
type Rendered struct {
	Body    any               // the body: JSON, form fields or text, as Format says
	Format  string            // json (default), form or text
	Headers map[string]string // extra HTTP headers
	Subject string            // email subject
	Text    string            // email body
}

// Body formats a template can send. json is the default; form is application/x-www-form-urlencoded (Twilio and other
// older APIs); text sends the rendered text as it is (ntfy's plain publish, plain-text receivers).
const (
	FormatJSON = "json"
	FormatForm = "form"
	FormatText = "text"
)

// reserved headers a template may not set: the signature, and what the HTTP client sets itself.
var reservedHeaders = map[string]bool{"webhook-id": true, "webhook-timestamp": true, "webhook-signature": true,
	"content-length": true, "host": true, "transfer-encoding": true, "connection": true}

// credentialHeaders hold credentials, so they belong in the subscription's sealed `auth`, never in the template
// (which is stored and shown in plain text).
var credentialHeaders = map[string]bool{"authorization": true, "proxy-authorization": true}

// ReservedHeader says why a header name cannot be set by a template or as a credential header ("" when it can).
func ReservedHeader(name string) string {
	switch k := strings.ToLower(strings.TrimSpace(name)); {
	case reservedHeaders[k]:
		return fmt.Sprintf("header %s is set by Fieldline and cannot be changed", name)
	case credentialHeaders[k]:
		return fmt.Sprintf("header %s holds a credential, so it is not kept in the template's plain-text headers: put it in the credentials (auth) instead, where it is stored encrypted", name)
	}
	return ""
}

// CheckTemplateConfig reports a template config that can never render, so a mistake shows when saving.
func CheckTemplateConfig(config map[string]any) error {
	if h, ok := config["headers"]; ok {
		m, ok := h.(map[string]any)
		if !ok {
			return fmt.Errorf("headers must be an object of header names to texts")
		}
		for k, v := range m {
			if _, ok := v.(string); !ok {
				return fmt.Errorf("header %s must be a text", k)
			}
			if why := ReservedHeader(k); why != "" {
				return errors.New(why)
			}
		}
	}
	for _, k := range []string{"subject", "text"} {
		if v, ok := config[k]; ok {
			if _, ok := v.(string); !ok {
				return fmt.Errorf("%s must be a text", k)
			}
		}
	}
	format, err := formatOf(config)
	if err != nil {
		return err
	}
	if body, ok := config["body"]; ok {
		switch _, isObj := body.(map[string]any); {
		case format == FormatForm && !isObj:
			return fmt.Errorf("a form body must be an object of field names to values, like {\"Body\": \"{{ summary }}\"}")
		case format == FormatText:
			if _, ok := body.(string); !ok {
				return fmt.Errorf("a text body must be one text, like \"{{ summary }}\"")
			}
		}
	}
	// Render against an empty context: catches unclosed braces, bad paths and unknown filters.
	_, err = RenderTemplate(config, map[string]any{})
	return err
}

func formatOf(config map[string]any) (string, error) {
	v, ok := config["format"]
	if !ok || v == nil {
		return FormatJSON, nil
	}
	s, _ := v.(string)
	switch s {
	case FormatJSON, FormatForm, FormatText:
		return s, nil
	}
	return "", fmt.Errorf("format must be json, form or text")
}

// RenderTemplate renders a template.v1 config against a context.
func RenderTemplate(config map[string]any, vars map[string]any) (*Rendered, error) {
	format, err := formatOf(config)
	if err != nil {
		return nil, err
	}
	out := &Rendered{Headers: map[string]string{}, Format: format}
	body, ok := config["body"]
	if !ok {
		// No body: the summary and link, which most JSON receivers can show.
		body = map[string]any{"text": "{{ summary }}{{ link | prefix: \"\n\" }}"}
		if format == FormatText {
			body = "{{ summary }}{{ link | prefix: \"\n\" }}"
		}
	}
	if out.Body, err = RenderValue(body, vars); err != nil {
		return nil, err
	}
	if h, ok := config["headers"].(map[string]any); ok {
		for k, v := range h {
			s, _ := v.(string)
			if out.Headers[k], err = RenderText(s, vars); err != nil {
				return nil, err
			}
		}
	}
	subject, ok := config["subject"].(string)
	if !ok {
		subject = "[Fieldline] {{ summary | truncate: 120 }}"
	}
	if out.Subject, err = RenderText(subject, vars); err != nil {
		return nil, err
	}
	out.Subject = strings.Join(strings.Fields(out.Subject), " ") // a subject is one line
	text, ok := config["text"].(string)
	if !ok {
		text = "{{ summary }}\n{{ address | suffix: \"\n\" }}{{ link | prefix: \"\nOpen the job: \" }}"
	}
	if out.Text, err = RenderText(text, vars); err != nil {
		return nil, err
	}
	return out, nil
}

// Encode is the HTTP body and content type of a rendered payload. A form body is the object's members as fields,
// in key order: texts as they are, numbers and booleans as text, an array as the field repeated, other values as
// JSON, and null left out.
func Encode(r *Rendered) ([]byte, string, error) {
	switch r.Format {
	case FormatForm:
		var b strings.Builder
		add := func(k string, v any) {
			if b.Len() > 0 {
				b.WriteByte('&')
			}
			b.WriteString(url.QueryEscape(k))
			b.WriteByte('=')
			b.WriteString(url.QueryEscape(Text(v)))
		}
		fields, ok := r.Body.(Obj)
		if !ok {
			return nil, "", fmt.Errorf("a form body must be an object of field names to values")
		}
		for _, kv := range fields {
			switch v := kv.V.(type) {
			case nil:
			case []any:
				for _, x := range v {
					if x != nil {
						add(kv.K, x)
					}
				}
			default:
				add(kv.K, v)
			}
		}
		return []byte(b.String()), "application/x-www-form-urlencoded", nil
	case FormatText:
		return []byte(Text(r.Body)), "text/plain; charset=utf-8", nil
	}
	b, err := Marshal(r.Body)
	return b, "application/json", err
}

// Render runs a subscription's transform for an event: the template's full output, or a built-in transform's body.
// nil means the transform skips this event. secret is what {{ secret }} reads: the destination's credential when
// sending, a mask when showing (see webhooks.Auth).
func Render(ctx context.Context, q db.Querier, key string, e events.Row, config map[string]any, secret string) (*Rendered, error) {
	if key == TemplateKey {
		vars := Context(ctx, q, e, config)
		vars["secret"] = secret
		return RenderTemplate(config, vars)
	}
	t := Get(key)
	if t == nil {
		return nil, fmt.Errorf("unknown transform '%s'", key)
	}
	obj, err := t.Apply(ctx, q, e, config)
	if err != nil || obj == nil {
		return nil, err
	}
	return &Rendered{Body: obj, Format: FormatJSON, Headers: map[string]string{}}, nil
}

func applyTemplate(ctx context.Context, q db.Querier, e events.Row, config map[string]any) (Obj, error) {
	r, err := RenderTemplate(config, Context(ctx, q, e, config))
	if err != nil {
		return nil, err
	}
	if o, ok := r.Body.(Obj); ok {
		return o, nil
	}
	return Obj{{"value", r.Body}}, nil
}
