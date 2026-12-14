package sync

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/willgoodson/fieldline/internal/httpx"
)

// Command payload validators. In TypeScript they are Ajv schemas (allErrors, no coercion, no defaults) compiled
// from the same TypeBox types as the matching REST endpoints, so a payload is checked as sent and every problem is
// listed, worded as Ajv words it. This is a small validator for the keywords those schemas use. The REST bodies are
// taken from the contract; the ones that differ from their endpoint (transition, updateTask, updateAssignment,
// addHold) are written out here as src/sync/routes.ts has them.

const (
	transitionSchema = `{"type":"object","required":["transition"],"properties":{
    "transition":{"type":"string","minLength":1},"input":{"type":"object","additionalProperties":true},"comment":{"type":"string"}}}`
	updateTaskSchema = `{"type":"object","additionalProperties":false,"properties":{
    "status":{"anyOf":[{"type":"string","enum":["open"]},{"type":"string","enum":["in_progress"]},{"type":"string","enum":["done"]},{"type":"string","enum":["cancelled"]}]},
    "assignee":{"anyOf":[{"type":"null"},{"type":"string"}]},"description":{"anyOf":[{"type":"null"},{"type":"string"}]}}}`
	updateAssignmentSchema = `{"type":"object","additionalProperties":false,"properties":{
    "status":{"anyOf":[{"type":"string","enum":["scheduled"]},{"type":"string","enum":["en_route"]},{"type":"string","enum":["on_site"]},{"type":"string","enum":["completed"]},{"type":"string","enum":["cancelled"]}]},
    "notes":{"anyOf":[{"type":"null"},{"type":"string"}]}}}`
	addHoldSchema = `{"type":"object","required":["type"],"properties":{
    "type":{"type":"string","pattern":"^[a-z][a-z0-9_]*$"},"reason":{"anyOf":[{"type":"null"},{"type":"string"}]},
    "expectedClearAt":{"anyOf":[{"type":"null"},{"type":"string","format":"date-time"}]}}}`
)

// schema is the subset of JSON Schema the payload types use. Properties keep their declared order, like Ajv.
type schema struct {
	Type       string
	Enum       []any
	AnyOf      []*schema
	Required   []string
	Props      []prop
	NoExtra    bool // additionalProperties: false
	Items      *schema
	MinLength  *int
	MaxLength  *int
	Pattern    *regexp.Regexp
	PatternSrc string
	Format     string
	Min, Max   *float64
	ExclMin    *float64
	ExclMax    *float64
	MinItems   *int
	MaxItems   *int
}

type prop struct {
	Key string
	S   *schema
}

func (s *schema) UnmarshalJSON(b []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(b, &raw); err != nil {
		return nil // `true` and other boolean schemas accept anything
	}
	get := func(k string, dst any) {
		if v, ok := raw[k]; ok {
			_ = json.Unmarshal(v, dst)
		}
	}
	get("type", &s.Type)
	get("enum", &s.Enum)
	get("anyOf", &s.AnyOf)
	get("required", &s.Required)
	get("items", &s.Items)
	get("minLength", &s.MinLength)
	get("maxLength", &s.MaxLength)
	get("minItems", &s.MinItems)
	get("maxItems", &s.MaxItems)
	get("format", &s.Format)
	get("minimum", &s.Min)
	get("maximum", &s.Max)
	get("exclusiveMinimum", &s.ExclMin)
	get("exclusiveMaximum", &s.ExclMax)
	if v, ok := raw["pattern"]; ok {
		if err := json.Unmarshal(v, &s.PatternSrc); err != nil {
			return err
		}
		re, err := regexp.Compile(s.PatternSrc)
		if err != nil {
			return err
		}
		s.Pattern = re
	}
	if v, ok := raw["additionalProperties"]; ok && string(bytes.TrimSpace(v)) == "false" {
		s.NoExtra = true
	}
	if v, ok := raw["properties"]; ok {
		dec := json.NewDecoder(bytes.NewReader(v))
		if _, err := dec.Token(); err != nil {
			return err
		}
		for dec.More() {
			kt, err := dec.Token()
			if err != nil {
				return err
			}
			var ps schema
			if err := dec.Decode(&ps); err != nil {
				return err
			}
			s.Props = append(s.Props, prop{kt.(string), &ps})
		}
	}
	return nil
}

// object is a decoded JSON object that remembers its key order (Ajv visits extra properties in that order).
type object struct {
	keys []string
	m    map[string]any
}

func decodeOrdered(raw []byte) (any, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	v, err := readValue(dec)
	return v, err == nil
}

func readValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			o := &object{m: map[string]any{}}
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				v, err := readValue(dec)
				if err != nil {
					return nil, err
				}
				k := kt.(string)
				if _, dup := o.m[k]; !dup {
					o.keys = append(o.keys, k)
				}
				o.m[k] = v
			}
			_, err := dec.Token()
			return o, err
		case '[':
			arr := []any{}
			for dec.More() {
				v, err := readValue(dec)
				if err != nil {
					return nil, err
				}
				arr = append(arr, v)
			}
			_, err := dec.Token()
			return arr, err
		}
	}
	return tok, nil
}

type problem struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

type validators map[string]*schema

func compileValidators(spec *httpx.Spec) (validators, error) {
	v := validators{}
	for typ, src := range map[string]string{"transition": transitionSchema, "updateTask": updateTaskSchema,
		"updateAssignment": updateAssignmentSchema, "addHold": addHoldSchema} {
		var s schema
		if err := json.Unmarshal([]byte(src), &s); err != nil {
			return nil, fmt.Errorf("sync: %s schema: %w", typ, err)
		}
		v[typ] = &s
	}
	var doc struct {
		Paths map[string]map[string]struct {
			RequestBody struct {
				Content map[string]struct {
					Schema json.RawMessage `json:"schema"`
				} `json:"content"`
			} `json:"requestBody"`
		} `json:"paths"`
	}
	if err := json.Unmarshal(spec.Raw, &doc); err != nil {
		return nil, err
	}
	for typ, ep := range map[string][2]string{
		"updateJob":   {"/jobs/{id}", "patch"},
		"submitForm":  {"/jobs/{id}/forms", "post"},
		"clearHolds":  {"/jobs/{id}/holds/clear", "post"},
		"recordUsage": {"/jobs/{id}/usage", "post"},
		"updateUsage": {"/usage/{id}", "patch"},
		"addComment":  {"/jobs/{id}/comments", "post"},
	} {
		body, ok := doc.Paths[ep[0]][ep[1]].RequestBody.Content["application/json"]
		if !ok {
			return nil, fmt.Errorf("sync: %s %s has no JSON body in the contract", ep[1], ep[0])
		}
		var s schema
		if err := json.Unmarshal(body.Schema, &s); err != nil {
			return nil, fmt.Errorf("sync: %s schema: %w", typ, err)
		}
		v[typ] = &s
	}
	return v, nil
}

// check validates a payload and returns every problem, Ajv style (`path` is the JSON pointer, "/" for the root).
func (v validators) check(typ string, payload any) []problem {
	var out []problem
	validate(v[typ], payload, "", &out)
	return out
}

func typeName(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case string:
		return "string"
	case json.Number:
		return "number"
	case float64:
		if t == math.Trunc(t) {
			return "integer"
		}
		return "number"
	case []any:
		return "array"
	case *object, map[string]any:
		return "object"
	}
	return "unknown"
}

func typeOK(want string, v any) bool {
	got := typeName(v)
	return got == want || (want == "number" && got == "integer")
}

func number(v any) (float64, bool) {
	switch t := v.(type) {
	case float64:
		return t, true
	case json.Number:
		f, err := t.Float64()
		return f, err == nil
	}
	return 0, false
}

var dateTime = regexp.MustCompile(`(?i)^(\d\d\d\d)-(\d\d)-(\d\d)[t\s](?:[0-2]\d:[0-5]\d:[0-5]\d|23:59:60)(?:\.\d+)?(?:z|[+-]\d\d(?::?\d\d)?)$`)

func validDateTime(s string) bool {
	m := dateTime.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	_, err := time.Parse("2006-01-02", m[1]+"-"+m[2]+"-"+m[3])
	return err == nil
}

func validate(s *schema, v any, path string, out *[]problem) {
	at := path
	if at == "" {
		at = "/"
	}
	add := func(msg string) { *out = append(*out, problem{at, msg}) }
	if len(s.AnyOf) > 0 {
		var branch []problem
		for _, b := range s.AnyOf {
			var errs []problem
			validate(b, v, path, &errs)
			if len(errs) == 0 {
				return
			}
			branch = append(branch, errs...)
		}
		*out = append(*out, branch...)
		add("must match a schema in anyOf")
		return
	}
	if s.Type != "" && !typeOK(s.Type, v) {
		add("must be " + s.Type)
		return
	}
	if len(s.Enum) > 0 {
		found := false
		for _, e := range s.Enum {
			if e == v {
				found = true
			}
		}
		if !found {
			if len(s.Enum) == 1 {
				add("must be equal to constant")
			} else {
				add("must be equal to one of the allowed values")
			}
			return
		}
	}
	switch t := v.(type) {
	case float64:
		if s.Min != nil && t < *s.Min {
			add(fmt.Sprintf("must be >= %v", *s.Min))
		}
		if s.Max != nil && t > *s.Max {
			add(fmt.Sprintf("must be <= %v", *s.Max))
		}
		if s.ExclMin != nil && t <= *s.ExclMin {
			add(fmt.Sprintf("must be > %v", *s.ExclMin))
		}
		if s.ExclMax != nil && t >= *s.ExclMax {
			add(fmt.Sprintf("must be < %v", *s.ExclMax))
		}
	case string:
		n := utf8.RuneCountInString(t)
		if s.MaxLength != nil && n > *s.MaxLength {
			add(fmt.Sprintf("must NOT have more than %d characters", *s.MaxLength))
		}
		if s.MinLength != nil && n < *s.MinLength {
			add(fmt.Sprintf("must NOT have fewer than %d characters", *s.MinLength))
		}
		if s.Pattern != nil && !s.Pattern.MatchString(t) {
			add(`must match pattern "` + s.PatternSrc + `"`)
		}
		if s.Format == "date-time" && !validDateTime(t) {
			add(`must match format "date-time"`)
		}
	case []any:
		if s.MaxItems != nil && len(t) > *s.MaxItems {
			add(fmt.Sprintf("must NOT have more than %d items", *s.MaxItems))
		}
		if s.MinItems != nil && len(t) < *s.MinItems {
			add(fmt.Sprintf("must NOT have fewer than %d items", *s.MinItems))
		}
		if s.Items != nil {
			for i, item := range t {
				validate(s.Items, item, fmt.Sprintf("%s/%d", path, i), out)
			}
		}
	case *object:
		for _, r := range s.Required {
			if _, ok := t.m[r]; !ok {
				add(fmt.Sprintf("must have required property '%s'", r))
			}
		}
		if s.NoExtra {
			for _, k := range t.keys {
				if !slicesHasProp(s.Props, k) {
					add("must NOT have additional properties")
				}
			}
		}
		for _, p := range s.Props {
			if pv, ok := t.m[p.Key]; ok {
				validate(p.S, pv, path+"/"+strings.NewReplacer("~", "~0", "/", "~1").Replace(p.Key), out)
			}
		}
	}
}

func slicesHasProp(props []prop, k string) bool {
	for _, p := range props {
		if p.Key == k {
			return true
		}
	}
	return false
}
