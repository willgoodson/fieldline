package httpx

import (
	"math"
	"strconv"
	"strings"

	"github.com/getkin/kin-openapi/openapi3"
)

// Ajv-compatible type coercion (`coerceTypes: 'array'`) and defaults (`useDefaults: true`), applied before
// validation exactly where the TypeScript server's Ajv would apply them: query strings and path params become
// numbers and booleans, a scalar becomes a one-element array where the schema wants an array (and back), and in a
// null-first union (`Nullable`) "" becomes null. Defaults are filled for missing object properties, but not inside
// anyOf/oneOf branches (Ajv ignores them there).

func jsonType(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		if x == math.Trunc(x) && !math.IsInf(x, 0) {
			return "integer"
		}
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	}
	return ""
}

func typeMatches(t, actual string) bool {
	return t == actual || (t == "number" && actual == "integer")
}

// jsNumber parses like JavaScript's unary + on a non-empty string (`data == +data` in Ajv).
func jsNumber(s string) (float64, bool) {
	t := strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	if t == "" {
		return 0, true
	}
	if strings.ContainsAny(t, "_") || strings.EqualFold(t, "nan") || strings.HasPrefix(strings.ToLower(strings.TrimLeft(t, "+-")), "inf") {
		return 0, false
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil {
		if n, err2 := strconv.ParseInt(t, 0, 64); err2 == nil && (strings.HasPrefix(t, "0x") || strings.HasPrefix(t, "0o") || strings.HasPrefix(t, "0b")) {
			return float64(n), true
		}
		return 0, false
	}
	return f, true
}

// jsString is JavaScript's String(n) for the numbers that matter here.
func jsString(f float64) string {
	if f == math.Trunc(f) && math.Abs(f) < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	return strconv.FormatFloat(f, 'g', -1, 64)
}

// coerceScalar converts v to type t the way Ajv's coerceTypes does, or reports false.
func coerceScalar(v any, t string) (any, bool) {
	switch t {
	case "string":
		switch x := v.(type) {
		case float64:
			return jsString(x), true
		case bool:
			return strconv.FormatBool(x), true
		case nil:
			return "", true
		}
	case "number", "integer":
		switch x := v.(type) {
		case string:
			if f, ok := jsNumber(x); ok && (t == "number" || f == math.Trunc(f)) {
				return f, true
			}
		case bool:
			if x {
				return float64(1), true
			}
			return float64(0), true
		case nil:
			return float64(0), true
		}
	case "boolean":
		switch x := v.(type) {
		case string:
			if x == "true" {
				return true, true
			}
			if x == "false" {
				return false, true
			}
		case float64:
			if x == 1 {
				return true, true
			}
			if x == 0 {
				return false, true
			}
		case nil:
			return false, true
		}
	case "null":
		switch x := v.(type) {
		case string:
			if x == "" {
				return nil, true
			}
		case float64:
			if x == 0 {
				return nil, true
			}
		case bool:
			if !x {
				return nil, true
			}
		}
	}
	return v, false
}

func (s *Spec) branchValid(schema *openapi3.Schema, v any) bool {
	return schema.VisitJSON(v, s.visitOpts...) == nil
}

// coerce returns v coerced to schema, with defaults applied (unless inside a union branch).
func (s *Spec) coerce(ref *openapi3.SchemaRef, v any, defaults bool) any {
	if ref == nil || ref.Value == nil {
		return v
	}
	schema := ref.Value
	for _, sub := range schema.AllOf {
		v = s.coerce(sub, v, defaults)
	}
	for _, branches := range []openapi3.SchemaRefs{schema.AnyOf, schema.OneOf} {
		for _, b := range branches {
			c := s.coerce(b, deepCopy(v), false)
			if b.Value != nil && s.branchValid(b.Value, c) {
				v = c
				break
			}
		}
	}
	if schema.Type != nil && len(*schema.Type) > 0 {
		types := *schema.Type
		actual := jsonType(v)
		matched := false
		for _, t := range types {
			if typeMatches(t, actual) {
				matched = true
				break
			}
		}
		if !matched {
			// coerceTypes 'array': [x] -> x for scalar schemas, x -> [x] for array schemas.
			if arr, ok := v.([]any); ok && len(arr) == 1 && !types.Includes("array") {
				v, actual = arr[0], jsonType(arr[0])
				for _, t := range types {
					if typeMatches(t, actual) {
						matched = true
					}
				}
			}
			if !matched && types.Includes("array") {
				if _, ok := v.([]any); !ok && actual != "object" {
					v, matched = []any{v}, true
				}
			}
			if !matched {
				for _, t := range types {
					if c, ok := coerceScalar(v, t); ok {
						v = c
						break
					}
				}
			}
		}
	}
	switch x := v.(type) {
	case map[string]any:
		for name, p := range schema.Properties {
			if val, ok := x[name]; ok {
				x[name] = s.coerce(p, val, defaults)
			} else if defaults && p.Value != nil && p.Value.Default != nil {
				x[name] = deepCopy(p.Value.Default)
			}
		}
		if ap := schema.AdditionalProperties.Schema; ap != nil {
			for name, val := range x {
				if _, known := schema.Properties[name]; !known {
					x[name] = s.coerce(ap, val, defaults)
				}
			}
		}
	case []any:
		if schema.Items != nil {
			for i := range x {
				x[i] = s.coerce(schema.Items, x[i], defaults)
			}
		}
	}
	return v
}

func deepCopy(v any) any {
	switch x := v.(type) {
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			m[k] = deepCopy(e)
		}
		return m
	case []any:
		a := make([]any, len(x))
		for i, e := range x {
			a[i] = deepCopy(e)
		}
		return a
	}
	return v
}
