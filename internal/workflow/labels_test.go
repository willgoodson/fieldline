package workflow

import (
	"encoding/json"
	"testing"

	"github.com/willgoodson/fieldline/internal/httpx"
)

func TestGuardReasonsUseLabels(t *testing.T) {
	labels := &Labels{Departments: map[string]string{"scheduling": "Scheduling & Dispatch"}}
	FieldLabelsFromSchema(json.RawMessage(`{"type":"object","properties":{"install_method":{"title":"Install method","enum":["aerial","existing_conduit"],"x-labels":{"existing_conduit":"Existing conduit"}}}}`), labels)

	lead := testCtx(func(c *GuardContext) {
		c.Labels = labels
		c.Principal = testPrincipal(func(p *httpx.Principal) { p.Role = "department_lead"; p.Departments = []string{"locates"} })
	})
	f := AuthorizationFailure(Transition{Key: "schedule"}, lead)
	if f == nil || f.Guard != "department" || f.Message != "this stage belongs to Scheduling & Dispatch" || f.Details["department"] != "scheduling" {
		t.Fatalf("department failure = %+v", f)
	}

	noScope := testCtx(func(c *GuardContext) { c.Principal = testPrincipal(func(p *httpx.Principal) { p.Scopes = nil }) })
	if f := AuthorizationFailure(Transition{Key: "x"}, noScope); f == nil || f.Guard != "scope" || f.Details["scope"] != "jobs:transition" {
		t.Fatalf("scope failure = %+v", f)
	}

	g := Guard{Type: "fieldIn", Field: "install_method", Values: []any{"aerial", "existing_conduit"}}
	got := checkGuard(g, testCtx(func(c *GuardContext) { c.Labels = labels }))
	if got == nil || got.Message != "Install method must be Aerial or Existing conduit" {
		t.Fatalf("fieldIn failure = %+v", got)
	}
	// Without labels the keys are still made readable.
	if got := checkGuard(g, testCtx(nil)); got == nil || got.Message != "Install method must be Aerial or Existing conduit" {
		t.Fatalf("fieldIn failure without labels = %+v", got)
	}

	// Missing inputs read in words: the schema's title when known, else the humanized key.
	in := Guard{Type: "requiredInput", Fields: []string{"cancel_reason", "install_method"}}
	if got := checkGuard(in, testCtx(func(c *GuardContext) { c.Labels = labels })); got == nil || got.Message != "Needs: Cancel reason, Install method" || got.Details["missing"] == nil {
		t.Fatalf("requiredInput failure = %+v", got)
	}
	rf := Guard{Type: "requiredFields", Fields: []string{"homes_passed"}}
	if got := checkGuard(rf, testCtx(nil)); got == nil || got.Message != "Missing required fields: Homes passed" {
		t.Fatalf("requiredFields failure = %+v", got)
	}
}
