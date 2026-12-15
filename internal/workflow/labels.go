package workflow

import (
	"encoding/json"
	"strings"
)

// Labels turns the keys a guard reason would otherwise show (department keys, custom field paths, option values)
// into the names people see on screen. The jobs module fills it from the departments table and the job type's
// custom field schema; a nil Labels, or a key it does not know, falls back to a readable form of the key.
type Labels struct {
	// Departments maps a department key to its name.
	Departments map[string]string
	// Fields maps a custom field path (dotted) to its title.
	Fields map[string]string
	// Options maps a custom field path to its option values' labels (the schema's x-labels).
	Options map[string]map[string]string
}

// humanizeKey is the front end's cap(humanize(key)): underscores to spaces, first letter upper case.
func humanizeKey(key string) string {
	s := strings.ReplaceAll(key, "_", " ")
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

// Department is a department's name.
func (l *Labels) Department(key string) string {
	if l != nil {
		if n, ok := l.Departments[key]; ok && n != "" {
			return n
		}
	}
	return humanizeKey(key)
}

// Field is a custom field's label: its schema title, or its last path segment made readable.
func (l *Labels) Field(path string) string {
	if l != nil {
		if n, ok := l.Fields[path]; ok && n != "" {
			return n
		}
	}
	parts := strings.Split(path, ".")
	return humanizeKey(parts[len(parts)-1])
}

// FieldNames is Field for each path, in order: "cancel_reason" reads as "Cancel reason" when the schema has no title.
func (l *Labels) FieldNames(paths []string) []string {
	out := make([]string, len(paths))
	for i, p := range paths {
		out[i] = l.Field(p)
	}
	return out
}

// Option is the label of one value of a custom field.
func (l *Labels) Option(path string, v any) string {
	s := jsString(v)
	if l != nil {
		if n, ok := l.Options[path][s]; ok && n != "" {
			return n
		}
	}
	return humanizeKey(s)
}

// orList joins words as "a", "a or b", "a, b or c".
func orList(words []string) string {
	switch len(words) {
	case 0:
		return ""
	case 1:
		return words[0]
	}
	return strings.Join(words[:len(words)-1], ", ") + " or " + words[len(words)-1]
}

// FieldLabelsFromSchema reads titles and x-labels out of a job type's custom field schema (nested objects too).
func FieldLabelsFromSchema(raw json.RawMessage, l *Labels) {
	if len(raw) == 0 {
		return
	}
	var schema map[string]any
	if json.Unmarshal(raw, &schema) != nil {
		return
	}
	if l.Fields == nil {
		l.Fields = map[string]string{}
	}
	if l.Options == nil {
		l.Options = map[string]map[string]string{}
	}
	var walk func(obj map[string]any, prefix string)
	walk = func(obj map[string]any, prefix string) {
		props, _ := obj["properties"].(map[string]any)
		for name, p := range props {
			prop, ok := p.(map[string]any)
			if !ok {
				continue
			}
			path := prefix + name
			if t, ok := prop["title"].(string); ok && t != "" {
				l.Fields[path] = t
			}
			if xl, ok := prop["x-labels"].(map[string]any); ok {
				opts := map[string]string{}
				for k, v := range xl {
					if s, ok := v.(string); ok {
						opts[k] = s
					}
				}
				l.Options[path] = opts
			}
			walk(prop, path+".")
		}
	}
	walk(schema, "")
}
