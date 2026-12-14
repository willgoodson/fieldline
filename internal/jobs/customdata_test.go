package jobs

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// Property order is the one Postgres jsonb stores (shorter keys first, then bytewise), as the server reads it.
const ajvSchema = `{"type":"object","required":["a","n"],"additionalProperties":false,"properties":{
 "a":{"type":"string","minLength":2,"pattern":"^x"},"e":{"enum":["p","q"]},"f":{"type":"string","format":"email"},
 "l":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"number"}},"n":{"type":"integer","maximum":9},
 "o":{"oneOf":[{"type":"string"},{"type":"number"}]},"ex":{"type":"number","exclusiveMinimum":0,"multipleOf":5}}}`

func problemsOf(t *testing.T, jt *JobTypeRow, data map[string]any) []workflow.Problem {
	t.Helper()
	err := ValidateCustomData(jt, data)
	he, ok := err.(*httpx.Error)
	if !ok || he.Code != "invalid_custom_data" {
		t.Fatalf("expected invalid_custom_data, got %v", err)
	}
	return he.Details["problems"].([]workflow.Problem)
}

// Wording and order follow Ajv with allErrors (compared with the TypeScript server's answers).
func TestValidateCustomDataWordsErrorsLikeAjv(t *testing.T) {
	jt := &JobTypeRow{Key: "t_ajv", CustomFieldSchema: json.RawMessage(ajvSchema), UpdatedAt: time.Now()}
	got := problemsOf(t, jt, map[string]any{"n": 1.5, "a": "y", "e": "z", "f": "nope", "l": []any{}, "extra": 1, "more": 2})
	want := []workflow.Problem{
		{Path: "/", Message: "must NOT have additional properties"},
		{Path: "/", Message: "must NOT have additional properties"},
		{Path: "/a", Message: "must NOT have fewer than 2 characters"},
		{Path: "/a", Message: `must match pattern "^x"`},
		{Path: "/e", Message: "must be equal to one of the allowed values"},
		{Path: "/f", Message: `must match format "email"`},
		{Path: "/l", Message: "must NOT have fewer than 1 items"},
		{Path: "/n", Message: "must be integer"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("problems = %v\nwant %v", got, want)
	}
	got = problemsOf(t, jt, map[string]any{"a": "xx"})
	if !reflect.DeepEqual(got, []workflow.Problem{{Path: "/", Message: "must have required property 'n'"}}) {
		t.Fatalf("missing property: %v", got)
	}
	got = problemsOf(t, jt, map[string]any{"a": "xx", "n": 4.0, "l": []any{1.0, 1.0}, "o": true, "ex": -1.0})
	want = []workflow.Problem{
		{Path: "/l", Message: "must NOT have duplicate items (items ## 1 and 0 are identical)"},
		{Path: "/o", Message: "must be string"},
		{Path: "/o", Message: "must be number"},
		{Path: "/o", Message: "must match exactly one schema in oneOf"},
		{Path: "/ex", Message: "must be > 0"},
		{Path: "/ex", Message: "must be multiple of 5"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("problems = %v\nwant %v", got, want)
	}
}

func TestValidateCustomDataCachesCompiledSchemaPerRevision(t *testing.T) {
	now := time.Now()
	jt := &JobTypeRow{Key: "t_cache", CustomFieldSchema: json.RawMessage(`{"type":"object","required":["a"]}`), UpdatedAt: now}
	if err := ValidateCustomData(jt, map[string]any{"a": 1}); err != nil {
		t.Fatal(err)
	}
	// Same key and updatedAt: the cached schema is used, so a changed schema body is not seen.
	jt2 := &JobTypeRow{Key: "t_cache", CustomFieldSchema: json.RawMessage(`{"type":"object","required":["b"]}`), UpdatedAt: now}
	if err := ValidateCustomData(jt2, map[string]any{"a": 1}); err != nil {
		t.Fatalf("expected the cached schema: %v", err)
	}
	jt2.UpdatedAt = now.Add(time.Second)
	if err := ValidateCustomData(jt2, map[string]any{"a": 1}); err == nil {
		t.Fatal("a new revision must recompile")
	}
}
