package httpx

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/getkin/kin-openapi/openapi3"
)

// Spec is the API contract (openapi/openapi.json) compiled for request validation.
type Spec struct {
	Doc       *openapi3.T
	Raw       []byte
	ops       map[string]*operation // "GET /jobs/{id}"
	visitOpts []openapi3.SchemaValidationOption
}

// operation holds one operation's request schemas, shaped like the objects Fastify hands to Ajv.
type operation struct {
	key     string
	params  *openapi3.SchemaRef
	query   *openapi3.SchemaRef
	headers *openapi3.SchemaRef
	body    *openapi3.SchemaRef
	bodyReq bool
}

// LoadSpec parses the OpenAPI document.
func LoadSpec(raw []byte) (*Spec, error) {
	loader := openapi3.NewLoader()
	doc, err := loader.LoadFromData(raw)
	if err != nil {
		return nil, fmt.Errorf("openapi.json: %w", err)
	}
	s := &Spec{Doc: doc, Raw: raw, ops: map[string]*operation{}}
	s.visitOpts = []openapi3.SchemaValidationOption{
		openapi3.EnableJSONSchema2020(),
		openapi3.WithJSONSchema2020Cache(&openapi3.JSONSchema2020Cache{}),
		openapi3.MultiErrors(),
		openapi3.EnableFormatValidation(),
		openapi3.VisitAsRequest(),
	}
	for path, item := range doc.Paths.Map() {
		for method, op := range item.Operations() {
			o := &operation{key: method + " " + path}
			params := map[string]*openapi3.Schema{}
			for _, pr := range append(append(openapi3.Parameters{}, item.Parameters...), op.Parameters...) {
				p := pr.Value
				if p == nil {
					continue
				}
				in := p.In
				if params[in] == nil {
					params[in] = openapi3.NewObjectSchema()
				}
				name := p.Name
				if in == "header" {
					name = strings.ToLower(name)
				}
				params[in].Properties[name] = p.Schema
				if p.Required {
					params[in].Required = append(params[in].Required, name)
				}
			}
			ref := func(s *openapi3.Schema) *openapi3.SchemaRef {
				if s == nil {
					return nil
				}
				return openapi3.NewSchemaRef("", s)
			}
			o.params, o.query, o.headers = ref(params["path"]), ref(params["query"]), ref(params["header"])
			if rb := op.RequestBody; rb != nil && rb.Value != nil {
				if mt := rb.Value.Content.Get("application/json"); mt != nil {
					o.body = mt.Schema
				}
				o.bodyReq = rb.Value.Required
			}
			s.ops[o.key] = o
		}
	}
	return s, nil
}

// Operations lists "METHOD /path" for every operation in the contract, sorted.
func (s *Spec) Operations() []string {
	out := make([]string, 0, len(s.ops))
	for k := range s.ops {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Has reports whether the contract has the operation.
func (s *Spec) Has(method, path string) bool { _, ok := s.ops[method+" "+path]; return ok }

// ValidationError is Fastify's validation error: 400 validation_failed with the Ajv-style problems.
type ValidationError struct {
	Context  string // body, querystring, params, headers
	Problems []ValidationProblem
}

// ValidationProblem is one failed check: `path` is the JSON pointer of the value (or the context for the root).
type ValidationProblem struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

func (e *ValidationError) Error() string {
	msgs := make([]string, len(e.Problems))
	for i, p := range e.Problems {
		path := p.Path
		if path == e.Context {
			path = ""
		}
		msgs[i] = e.Context + path + " " + p.Message
	}
	return strings.Join(msgs, ", ")
}

// Problem renders the problem+json the TypeScript error handler sends for a validation error.
func (e *ValidationError) Problem() Problem {
	return ProblemOf(400, "validation_failed", "Request validation failed", e.Error(), map[string]any{"problems": e.Problems})
}

// validate coerces and checks one part of the request; it returns the coerced value.
func (s *Spec) validate(ctx string, schema *openapi3.SchemaRef, v any) (any, error) {
	if schema == nil || schema.Value == nil {
		return v, nil
	}
	v = s.coerce(schema, v, true)
	err := schema.Value.VisitJSON(v, s.visitOpts...)
	if err == nil {
		return v, nil
	}
	return v, &ValidationError{Context: ctx, Problems: problemsOf(ctx, err)}
}

func problemsOf(ctx string, err error) []ValidationProblem {
	var out []ValidationProblem
	// A failed anyOf/oneOf: Ajv (allErrors) lists every branch's errors, then the union's own line.
	if se, ok := err.(*openapi3.SchemaError); ok && (se.SchemaField == "anyOf" || se.SchemaField == "oneOf") && se.Origin != nil {
		out = problemsOf(ctx, se.Origin)
		path := ctx
		if ptr := se.JSONPointer(); len(ptr) > 0 {
			path = "/" + strings.Join(ptr, "/")
		}
		last := ValidationProblem{Path: path, Message: ajvMessage(se.SchemaField, "")}
		if n := len(out); n > 0 && out[n-1] == last { // nested wrappers of the same union
			return out
		}
		return append(out, last)
	}
	var multi openapi3.MultiError
	if errors.As(err, &multi) {
		for _, e := range multi {
			out = append(out, problemsOf(ctx, e)...)
		}
		return out
	}
	var se *openapi3.SchemaError
	if !errors.As(err, &se) {
		return []ValidationProblem{{Path: ctx, Message: err.Error()}}
	}
	path := ctx
	if ptr := se.JSONPointer(); len(ptr) > 0 {
		path = "/" + strings.Join(ptr, "/")
	}
	if se.SchemaField == "required" {
		var out []ValidationProblem
		for _, m := range quoted.FindAllStringSubmatch(reasonText(se.Reason), -1) {
			out = append(out, ValidationProblem{Path: path, Message: fmt.Sprintf("must have required property '%s'", m[1])})
		}
		if len(out) > 0 {
			return out
		}
	}
	return []ValidationProblem{{Path: path, Message: ajvMessage(se.SchemaField, reasonText(se.Reason))}}
}

var (
	reasonPrefix = regexp.MustCompile(`^(?:error at "[^"]*": )?(?:at '[^']*': )?`)
	quoted       = regexp.MustCompile(`'([^']*)'`)
	gotWant      = regexp.MustCompile(`got (\S+), want (\S+)`)
	wantPattern  = regexp.MustCompile(`does not match pattern '(.*)'$`)
	wantFormat   = regexp.MustCompile(`is not valid '([^']*)'`)
)

// reasonText is the first line of a JSON Schema 2020 validator reason without its location prefix.
func reasonText(reason string) string {
	first, _, _ := strings.Cut(reason, "\n")
	return reasonPrefix.ReplaceAllString(first, "")
}

// ajvMessage words a failed keyword the way Ajv does, so problem details read the same from both servers.
func ajvMessage(keyword, reason string) string {
	want := ""
	if m := gotWant.FindStringSubmatch(reason); m != nil {
		want = ajvNumber(strings.TrimSuffix(m[2], ","))
	}
	switch keyword {
	case "type":
		if want != "" {
			return "must be " + want
		}
	case "anyOf":
		return "must match a schema in anyOf"
	case "oneOf":
		return "must match exactly one schema in oneOf"
	case "enum":
		// TypeBox literals are exported as one-value enums; Ajv saw them as const.
		if strings.HasPrefix(reason, "value must be '") || strings.HasPrefix(reason, "value must be ") && !strings.Contains(reason, "one of") {
			return "must be equal to constant"
		}
		return "must be equal to one of the allowed values"
	case "const":
		return "must be equal to constant"
	case "minimum":
		return "must be >= " + want
	case "maximum":
		return "must be <= " + want
	case "exclusiveMinimum":
		return "must be > " + want
	case "exclusiveMaximum":
		return "must be < " + want
	case "minLength":
		return "must NOT have fewer than " + want + " characters"
	case "maxLength":
		return "must NOT have more than " + want + " characters"
	case "minItems":
		return "must NOT have fewer than " + want + " items"
	case "maxItems":
		return "must NOT have more than " + want + " items"
	case "additionalProperties":
		return "must NOT have additional properties"
	case "pattern":
		if m := wantPattern.FindStringSubmatch(reason); m != nil {
			return `must match pattern "` + strings.ReplaceAll(m[1], `\\`, `\`) + `"`
		}
	case "format":
		if m := wantFormat.FindStringSubmatch(reason); m != nil {
			return `must match format "` + m[1] + `"`
		}
	}
	return reason
}

// validateRequest checks params, query, headers and body in Fastify's order and stores the coerced input.
func (s *Spec) validateRequest(_ context.Context, op *operation, r *http.Request, in *Input) error {
	params := map[string]any{}
	if op.params != nil {
		for name := range op.params.Value.Properties {
			params[name] = r.PathValue(name)
		}
	}
	v, err := s.validate("params", op.params, params)
	if err != nil {
		return err
	}
	in.Params, _ = v.(map[string]any)

	query := queryObject(r)
	v, err = s.validate("querystring", op.query, query)
	if err != nil {
		return err
	}
	in.Query, _ = v.(map[string]any)

	if op.headers != nil {
		headers := map[string]any{}
		for name := range op.headers.Value.Properties {
			if vals := r.Header.Values(name); len(vals) > 0 {
				headers[name] = strings.Join(vals, ", ")
			}
		}
		if _, err := s.validate("headers", op.headers, headers); err != nil {
			return err
		}
	}

	if op.body != nil && (in.BodyPresent || op.bodyReq) {
		var body any
		if in.BodyPresent {
			body = in.Body
		}
		v, err = s.validate("body", op.body, body)
		if err != nil {
			return err
		}
		in.Body = v
	}
	return nil
}

// queryObject is the query string as Fastify parses it: a string per key, an array for repeated keys.
func queryObject(r *http.Request) map[string]any {
	out := map[string]any{}
	for k, vals := range r.URL.Query() {
		if len(vals) == 1 {
			out[k] = vals[0]
		} else {
			arr := make([]any, len(vals))
			for i, v := range vals {
				arr[i] = v
			}
			out[k] = arr
		}
	}
	return out
}

// ajvNumber prints a limit the way JavaScript does (104857600, 1000), not as 1.048576e+08 or 1,000.
func ajvNumber(s string) string {
	s = strings.ReplaceAll(s, ",", "")
	if mant, exp, ok := strings.Cut(s, "×10"); ok { // 1.048576×10⁰⁸
		sup := strings.NewReplacer("⁰", "0", "¹", "1", "²", "2", "³", "3", "⁴", "4", "⁵", "5", "⁶", "6", "⁷", "7", "⁸", "8", "⁹", "9", "⁻", "-")
		s = mant + "e" + sup.Replace(exp)
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return s
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}
