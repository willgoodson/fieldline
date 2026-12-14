package workflow

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/willgoodson/fieldline/internal/httpx"
	seeddata "github.com/willgoodson/fieldline/seed"
)

type seededData struct {
	Departments []struct {
		Key string `json:"key"`
	} `json:"departments"`
	JobTypes []struct {
		Key string `json:"key"`
	} `json:"jobTypes"`
	Workflows map[string]struct {
		Definition json.RawMessage `json:"definition"`
	} `json:"workflows"`
}

func loadSeed(t *testing.T) (depts map[string]bool, jobTypes map[string]bool, defs map[string]*Definition, rawDefs map[string]any) {
	t.Helper()
	var s seededData
	if err := json.Unmarshal(seeddata.FiberJSON, &s); err != nil {
		t.Fatal(err)
	}
	depts = map[string]bool{}
	for _, d := range s.Departments {
		depts[d.Key] = true
	}
	jobTypes = map[string]bool{}
	for _, jt := range s.JobTypes {
		jobTypes[jt.Key] = true
	}
	defs = map[string]*Definition{}
	rawDefs = map[string]any{}
	for k, w := range s.Workflows {
		d, err := ParseDefinition(w.Definition)
		if err != nil {
			t.Fatalf("%s: %v", k, err)
		}
		defs[k] = d
		var raw any
		if err := json.Unmarshal(w.Definition, &raw); err != nil {
			t.Fatalf("%s raw: %v", k, err)
		}
		rawDefs[k] = raw
	}
	return depts, jobTypes, defs, rawDefs
}

func strPtr(s string) *string { return &s }
func intPtr(n int) *int       { return &n }

func testPrincipal(over func(*httpx.Principal)) *httpx.Principal {
	p := &httpx.Principal{
		ClientID:    "cli_x",
		Name:        "x",
		Role:        "dispatcher",
		Scopes:      []string{"jobs:transition"},
		OrgID:       nil,
		Departments: []string{},
	}
	if over != nil {
		over(p)
	}
	return p
}

func testCtx(over func(*GuardContext)) *GuardContext {
	entered, _ := time.Parse(time.RFC3339, "2026-12-10T12:00:00Z")
	c := &GuardContext{
		Job: JobFacts{
			Stage:          "received",
			StageEnteredAt: entered,
			CustomData:     map[string]any{},
			HasLocation:    true,
			AssignedOrgID:  nil,
			Department:     strPtr("scheduling"),
		},
		OpenHolds: []string{},
		Input:     map[string]any{},
		Principal: testPrincipal(nil),
	}
	if over != nil {
		over(c)
	}
	return c
}

func transitionByKey(t *testing.T, def *Definition, key string) Transition {
	t.Helper()
	for _, tr := range def.Transitions {
		if tr.Key == key {
			return tr
		}
	}
	t.Fatalf("transition %q not found", key)
	return Transition{}
}

func TestDefinitionValidationAcceptsSeededWorkflows(t *testing.T) {
	depts, jobTypes, _, rawDefs := loadSeed(t)
	for key, raw := range rawDefs {
		if problems := ValidateDefinition(raw, depts, jobTypes); len(problems) != 0 {
			t.Fatalf("seeded workflow %s had problems: %+v", key, problems)
		}
	}
}

func TestDefinitionValidationReportsStructuralAndSemanticProblems(t *testing.T) {
	depts, _, _, _ := loadSeed(t)
	var bad any
	_ = json.Unmarshal([]byte(`{
		"initialStage": "nope",
		"stages": [
			{"key": "a", "name": "A", "category": "open", "department": "ghost_dept"},
			{"key": "a", "name": "A again", "category": "active"},
			{"key": "orphan", "name": "Orphan", "category": "active"}
		],
		"transitions": [{"key": "go", "name": "Go", "from": ["a", "missing"], "to": "zzz"}]
	}`), &bad)

	problems := ValidateDefinition(bad, depts, nil)
	var messages []string
	for _, p := range problems {
		messages = append(messages, p.Message)
	}
	want := []string{
		"duplicate stage 'a'",
		"unknown department 'ghost_dept'",
		"initial stage 'nope' is not defined",
		"at least one stage must have category 'done'",
		"unknown stage 'zzz'",
		"unknown stage 'missing'",
		"stage 'orphan' is unreachable",
	}
	for _, w := range want {
		if !slices.Contains(messages, w) {
			t.Errorf("missing problem %q in %v", w, messages)
		}
	}
}

func TestDefinitionValidationRejectsMalformedShapesWithJSONPointers(t *testing.T) {
	var malformed any
	_ = json.Unmarshal([]byte(`{"initialStage":"x","stages":[],"transitions":[]}`), &malformed)
	problems := ValidateDefinition(malformed, nil, nil)
	if len(problems) == 0 {
		t.Fatal("expected shape problems")
	}
	if !strings.HasPrefix(problems[0].Path, "/") {
		t.Fatalf("expected JSON pointer path, got %q", problems[0].Path)
	}
}

func TestWildcardSourcesApplyToNonTerminalStagesOnly(t *testing.T) {
	_, _, defs, _ := loadSeed(t)
	drop := defs["drop_install"]
	inProg, err := drop.TransitionsFrom("in_progress")
	if err != nil {
		t.Fatal(err)
	}
	hasCancel := false
	for _, tr := range inProg {
		if tr.Key == "cancel" {
			hasCancel = true
		}
	}
	if !hasCancel {
		t.Fatal("expected cancel from in_progress")
	}
	closed, err := drop.TransitionsFrom("closed")
	if err != nil {
		t.Fatal(err)
	}
	for _, tr := range closed {
		if tr.Key == "cancel" {
			t.Fatal("did not expect cancel from terminal stage closed")
		}
	}
}

func TestGuardEvaluationListsEveryFailingGuard(t *testing.T) {
	_, _, defs, _ := loadSeed(t)
	drop := defs["drop_install"]
	schedule := transitionByKey(t, drop, "schedule")

	r := EvaluateTransition(schedule, testCtx(func(c *GuardContext) {
		c.Job.HasLocation = false
	}))
	if r.Allowed {
		t.Fatal("expected blocked")
	}
	var guards []string
	for _, f := range r.Failures {
		guards = append(guards, f.Guard)
	}
	wantGuards := []string{"requiredFields", "hasLocation", "hasAssignment"}
	if !reflect.DeepEqual(guards, wantGuards) {
		t.Fatalf("guards = %v, want %v", guards, wantGuards)
	}
	wantDetails := map[string]any{"missing": []string{"scheduled_date", "appointment_window"}}
	if !reflect.DeepEqual(r.Failures[0].Details, wantDetails) {
		t.Fatalf("details = %+v, want %+v", r.Failures[0].Details, wantDetails)
	}

	okRes := EvaluateTransition(schedule, testCtx(func(c *GuardContext) {
		c.ActiveAssignments = 1
		c.Job.CustomData = map[string]any{"scheduled_date": "2026-12-12", "appointment_window": "am"}
	}))
	if !okRes.Allowed || len(okRes.Failures) != 0 {
		t.Fatalf("expected allowed, got %+v", okRes)
	}
}

func TestGuardHoldsTasksAndFieldIn(t *testing.T) {
	_, _, defs, _ := loadSeed(t)
	drop := defs["drop_install"]

	locComplete := transitionByKey(t, drop, "locates_complete")
	r := EvaluateTransition(locComplete, testCtx(func(c *GuardContext) {
		c.Job.Stage = "locate_pending"
		c.Job.Department = strPtr("locates")
		c.OpenHolds = []string{"locate_pending"}
		c.Tasks = []TaskFact{
			{Status: "open", Department: "locates", Stage: strPtr("locate_pending")},
			{Status: "open", Department: "qa", Stage: strPtr("other")},
		}
	}))
	msgs := []string{r.Failures[0].Message, r.Failures[1].Message}
	wantMsgs := []string{"job has open holds: locate_pending", "1 task(s) still open"}
	if !reflect.DeepEqual(msgs, wantMsgs) {
		t.Fatalf("messages = %v, want %v", msgs, wantMsgs)
	}

	noDig := transitionByKey(t, drop, "ready_no_dig")
	if EvaluateTransition(noDig, testCtx(func(c *GuardContext) {
		c.Job.CustomData = map[string]any{"install_method": "underground"}
	})).Allowed {
		t.Fatal("expected underground to fail ready_no_dig")
	}
	if !EvaluateTransition(noDig, testCtx(func(c *GuardContext) {
		c.Job.CustomData = map[string]any{"install_method": "aerial"}
	})).Allowed {
		t.Fatal("expected aerial to pass ready_no_dig")
	}
}

func TestAuthorizationRolesOrgAndDepartmentScoping(t *testing.T) {
	_, _, defs, _ := loadSeed(t)
	startInstall := transitionByKey(t, defs["drop_install"], "start_install")

	rDept := EvaluateTransition(startInstall, testCtx(func(c *GuardContext) {
		c.Principal = testPrincipal(func(p *httpx.Principal) {
			p.Role = "technician"
			p.Departments = []string{"splicing"}
		})
		c.Job.Department = strPtr("field_ops")
	}))
	if rDept.Failures[0].Guard != "department" {
		t.Fatalf("got %+v, want department guard", rDept.Failures)
	}

	rOrg := EvaluateTransition(startInstall, testCtx(func(c *GuardContext) {
		c.Principal = testPrincipal(func(p *httpx.Principal) {
			p.Role = "contractor"
			p.OrgID = strPtr("org_a")
		})
		c.Job.AssignedOrgID = strPtr("org_b")
	}))
	if rOrg.Failures[0].Guard != "org" {
		t.Fatalf("got %+v, want org guard", rOrg.Failures)
	}

	rOrgOK := EvaluateTransition(startInstall, testCtx(func(c *GuardContext) {
		c.Principal = testPrincipal(func(p *httpx.Principal) {
			p.Role = "contractor"
			p.OrgID = strPtr("org_a")
		})
		c.Job.AssignedOrgID = strPtr("org_a")
	}))
	if !rOrgOK.Allowed {
		t.Fatalf("expected contractor in matching org allowed, got %+v", rOrgOK.Failures)
	}

	rRole := EvaluateTransition(startInstall, testCtx(func(c *GuardContext) {
		c.Principal = testPrincipal(func(p *httpx.Principal) { p.Role = "service" })
	}))
	if rRole.Failures[0].Guard != "role" {
		t.Fatalf("got %+v, want role guard", rRole.Failures)
	}

	rAdmin := EvaluateTransition(startInstall, testCtx(func(c *GuardContext) {
		c.Principal = testPrincipal(func(p *httpx.Principal) { p.Role = "admin" })
	}))
	if !rAdmin.Allowed {
		t.Fatalf("expected admin allowed, got %+v", rAdmin.Failures)
	}

	rScope := EvaluateTransition(startInstall, testCtx(func(c *GuardContext) {
		c.Principal = testPrincipal(func(p *httpx.Principal) {
			p.Role = "admin"
			p.Scopes = []string{}
		})
	}))
	if rScope.Failures[0].Guard != "scope" {
		t.Fatalf("got %+v, want scope guard", rScope.Failures)
	}
}

func TestFieldEvidenceAndProjectUsageGuards(t *testing.T) {
	tr := Transition{
		Key: "go", Name: "Go", From: []string{"a"}, To: "b",
		Guards: []Guard{
			{Type: "hasAssignment"},
			{Type: "formSubmitted", Form: "site_safety", Scope: strPtr("stage")},
			{Type: "attachments", Kind: strPtr("photo"), Tag: strPtr("ont"), Min: intPtr(2)},
		},
	}
	before, _ := time.Parse(time.RFC3339, "2026-12-10T11:00:00Z")
	after, _ := time.Parse(time.RFC3339, "2026-12-10T13:00:00Z")

	r := EvaluateTransition(tr, testCtx(func(c *GuardContext) {
		c.Forms = []FormFact{{TemplateKey: "site_safety", SubmittedAt: before}}
		c.Attachments = []AttachmentFact{
			{Kind: "photo", Tags: []string{"ont"}, StoredAt: after},
			{Kind: "photo", Tags: []string{"nid"}, StoredAt: after},
		}
	}))
	var msgs []string
	for _, f := range r.Failures {
		msgs = append(msgs, f.Message)
	}
	want := []string{
		"book a crew first",
		"form 'site_safety' has not been submitted in this stage",
		"needs 2 photo tagged 'ont'(s), has 1",
	}
	if !reflect.DeepEqual(msgs, want) {
		t.Fatalf("messages = %v, want %v", msgs, want)
	}

	okRes := EvaluateTransition(tr, testCtx(func(c *GuardContext) {
		c.ActiveAssignments = 1
		c.Forms = []FormFact{{TemplateKey: "site_safety", SubmittedAt: after}}
		c.Attachments = []AttachmentFact{
			{Kind: "photo", Tags: []string{"ont"}, StoredAt: before},
			{Kind: "photo", Tags: []string{"ont", "x"}, StoredAt: after},
		}
	}))
	if !okRes.Allowed {
		t.Fatalf("expected allowed, got %+v", okRes.Failures)
	}

	// Project & T&M guards: dependenciesComplete, childrenComplete, usageRecorded, usageReviewed, assignedOrg, requiredInput.
	extra := Transition{
		Key: "close", Name: "Close", From: []string{"a"}, To: "b",
		Guards: []Guard{
			{Type: "assignedOrg"},
			{Type: "requiredInput", Fields: []string{"note"}},
			{Type: "dependenciesComplete"},
			{Type: "childrenComplete", JobTypes: []string{"splice"}, Min: intPtr(1)},
			{Type: "usageRecorded", Kind: strPtr("labor"), Min: intPtr(1)},
			{Type: "usageReviewed"},
		},
	}
	blocked := EvaluateTransition(extra, testCtx(func(c *GuardContext) {
		c.Dependencies = []DependencyFact{{Number: "JOB-2026-000001", Category: "active"}, {Number: "JOB-2026-000002", Category: "cancelled"}}
		c.Children = []ChildFact{{Number: "JOB-2026-000003", JobType: "splice", Category: "open"}}
		c.Usage = []UsageFact{{Kind: "labor", Code: "L1", Status: "rejected"}, {Kind: "material", Code: "M1", Status: "submitted"}}
	}))
	if len(blocked.Failures) != 6 {
		t.Fatalf("expected 6 failures, got %+v", blocked.Failures)
	}

	passed := EvaluateTransition(extra, testCtx(func(c *GuardContext) {
		c.Job.AssignedOrgID = strPtr("org_1")
		c.Input = map[string]any{"note": "all done"}
		c.Dependencies = []DependencyFact{{Number: "JOB-2026-000001", Category: "done"}}
		c.Children = []ChildFact{{Number: "JOB-2026-000003", JobType: "splice", Category: "done"}}
		c.Usage = []UsageFact{{Kind: "labor", Code: "L1", Status: "approved"}}
	}))
	if !passed.Allowed {
		t.Fatalf("expected allowed, got %+v", passed.Failures)
	}
}

// A failed union reports what Ajv's allErrors does: every branch's errors in declaration order, then the anyOf error
// (checked against POST /workflows/validate on the TypeScript server).
func TestDefinitionValidationExpandsFailedUnionLikeAjv(t *testing.T) {
	def := map[string]any{
		"initialStage": "a",
		"stages":       []any{map[string]any{"key": "a", "name": "A", "category": "open"}, map[string]any{"key": "b", "name": "B", "category": "done"}},
		"transitions": []any{map[string]any{"key": "t", "name": "T", "from": []any{"a"}, "to": "b",
			"guards": []any{map[string]any{"type": "requiredFields", "fields": []any{}}}}},
	}
	got := ValidateDefinition(def, nil, nil)
	if len(got) != 32 {
		t.Fatalf("want 32 problems, got %d: %v", len(got), got)
	}
	first := []Problem{
		{"/transitions/0/guards/0/fields", "must NOT have fewer than 1 items"},
		{"/transitions/0/guards/0/type", "must be equal to constant"},
		{"/transitions/0/guards/0/fields", "must NOT have fewer than 1 items"},
		{"/transitions/0/guards/0", "must NOT have additional properties"},
	}
	for i, p := range first {
		if got[i] != p {
			t.Fatalf("problem %d = %v, want %v", i, got[i], p)
		}
	}
	if last := got[len(got)-1]; last != (Problem{"/transitions/0/guards/0", "must match a schema in anyOf"}) {
		t.Fatalf("last problem = %v", last)
	}
	// An integer that is not whole also fails its range, as in Ajv.
	def["transitions"].([]any)[0].(map[string]any)["guards"] = []any{map[string]any{"type": "attachments", "min": 0.5}}
	var msgs []string
	for _, p := range ValidateDefinition(def, nil, nil) {
		if p.Path == "/transitions/0/guards/0/min" {
			msgs = append(msgs, p.Message)
		}
	}
	if !reflect.DeepEqual(msgs, []string{"must be integer", "must be >= 1", "must be integer", "must be integer", "must be >= 1"}) { // attachments, childrenComplete, usageRecorded
		t.Fatalf("min problems = %v", msgs)
	}
}
