package workflow

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/willgoodson/fieldline/internal/httpx"
)

// GuardContext is the facts guards are evaluated against (src/workflow/engine.ts). Pure data: no database access
// here; the jobs module gathers it.
type GuardContext struct {
	Job JobFacts
	// OpenHolds are the types of the job's open holds.
	OpenHolds []string
	Tasks     []TaskFact
	// Forms are the form submissions on the job.
	Forms []FormFact
	// Attachments are the stored (not pending or deleted) attachments on the job.
	Attachments       []AttachmentFact
	ActiveAssignments int
	// Dependencies are the jobs this job depends on.
	Dependencies []DependencyFact
	// Children are the direct child jobs.
	Children []ChildFact
	// Usage is the time and material entries that are not deleted.
	Usage []UsageFact
	// Input was supplied with the transition request (already merged into Job.CustomData).
	Input     map[string]any
	Principal *httpx.Principal
	// Labels names departments, fields and options in the reasons; nil shows readable keys.
	Labels *Labels
}

// JobFacts is what guards read off the job.
type JobFacts struct {
	Stage          string
	StageEnteredAt time.Time
	CustomData     map[string]any
	HasLocation    bool
	AssignedOrgID  *string
	Department     *string
}

// TaskFact is one task of the job.
type TaskFact struct {
	Status     string
	Department string
	Stage      *string
}

// FormFact is one form submission.
type FormFact struct {
	TemplateKey string
	SubmittedAt time.Time
}

// AttachmentFact is one stored attachment.
type AttachmentFact struct {
	Kind     string
	Tags     []string
	StoredAt time.Time
}

// DependencyFact is a job this one waits on.
type DependencyFact struct {
	Number   string
	Category string
}

// ChildFact is a direct child job.
type ChildFact struct {
	Number   string
	JobType  string
	Category string
}

// UsageFact is a time and material entry.
type UsageFact struct {
	Kind   string
	Code   string
	Status string
}

// GuardFailure is one reason a transition is blocked.
type GuardFailure struct {
	Guard   string         `json:"guard"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

// TransitionEvaluation is a transition with whether the caller may take it now.
type TransitionEvaluation struct {
	Key      string         `json:"key"`
	Name     string         `json:"name"`
	To       string         `json:"to"`
	Allowed  bool           `json:"allowed"`
	Failures []GuardFailure `json:"failures"`
}

// GetPath reads a dotted path out of nested JSON objects. found is false where JavaScript would give undefined.
func GetPath(obj map[string]any, path string) (value any, found bool) {
	var cur any = obj
	for _, part := range strings.Split(path, ".") {
		switch c := cur.(type) {
		case map[string]any:
			v, ok := c[part]
			if !ok {
				return nil, false
			}
			cur = v
		case []any:
			i, err := strconv.Atoi(part)
			if err != nil || i < 0 || i >= len(c) {
				return nil, false
			}
			cur = c[i]
		default:
			return nil, false
		}
	}
	return cur, true
}

func isPresent(v any, found bool) bool {
	if !found || v == nil {
		return false
	}
	if s, ok := v.(string); ok && s == "" {
		return false
	}
	if a, ok := v.([]any); ok && len(a) == 0 {
		return false
	}
	return true
}

// jsString is JavaScript's String(v) for JSON values.
func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case float64:
		if x == math.Trunc(x) && math.Abs(x) < 1e21 {
			return strconv.FormatFloat(x, 'f', -1, 64)
		}
		return strconv.FormatFloat(x, 'g', -1, 64)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// jsEqual is JavaScript's === for parsed JSON values (objects and arrays are never equal).
func jsEqual(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	}
	return false
}

// ms drops the sub-millisecond part: JavaScript dates have millisecond precision.
func ms(t time.Time) int64 { return t.UnixMilli() }

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

func checkGuard(g Guard, ctx *GuardContext) *GuardFailure {
	fail := func(msg string, details map[string]any) *GuardFailure {
		return &GuardFailure{Guard: g.Type, Message: msg, Details: details}
	}
	switch g.Type {
	case "requiredFields":
		missing := []string{}
		for _, f := range g.Fields {
			v, ok := GetPath(ctx.Job.CustomData, f)
			if !isPresent(v, ok) {
				missing = append(missing, f)
			}
		}
		if len(missing) > 0 {
			return fail("Missing required fields: "+strings.Join(ctx.Labels.FieldNames(missing), ", "), map[string]any{"missing": missing})
		}
	case "requiredInput":
		missing := []string{}
		for _, f := range g.Fields {
			v, ok := GetPath(ctx.Input, f)
			if !isPresent(v, ok) {
				missing = append(missing, f)
			}
		}
		if len(missing) > 0 {
			return fail("Needs: "+strings.Join(ctx.Labels.FieldNames(missing), ", "), map[string]any{"missing": missing})
		}
	case "noOpenHolds":
		blocking := []string{}
		for _, h := range ctx.OpenHolds {
			if g.HoldTypes == nil || contains(g.HoldTypes, h) {
				blocking = append(blocking, h)
			}
		}
		if len(blocking) > 0 {
			return fail("job has open holds: "+strings.Join(blocking, ", "), map[string]any{"holds": blocking})
		}
	case "tasksComplete":
		scope := "stage"
		if g.Scope != nil {
			scope = *g.Scope
		}
		open := 0
		for _, t := range ctx.Tasks {
			inScope := scope == "job" || (t.Stage != nil && *t.Stage == ctx.Job.Stage)
			if (t.Status == "open" || t.Status == "in_progress") && inScope && (g.Department == nil || t.Department == *g.Department) {
				open++
			}
		}
		if open > 0 {
			return fail(fmt.Sprintf("%d task(s) still open", open), map[string]any{"openTasks": open})
		}
	case "fieldIn":
		value, found := GetPath(ctx.Job.CustomData, g.Field)
		for _, v := range g.Values {
			if found && jsEqual(v, value) {
				return nil
			}
		}
		strs := make([]string, len(g.Values))
		for i, v := range g.Values {
			strs[i] = jsString(v)
		}
		details := map[string]any{"field": g.Field, "values": strs}
		if found {
			details["value"] = value
		}
		words := make([]string, len(g.Values))
		for i, v := range g.Values {
			words[i] = ctx.Labels.Option(g.Field, v)
		}
		if len(words) == 1 {
			return fail(ctx.Labels.Field(g.Field)+" must be "+words[0], details)
		}
		return fail(ctx.Labels.Field(g.Field)+" must be "+orList(words), details)
	case "hasLocation":
		if !ctx.Job.HasLocation {
			return fail("job has no location", nil)
		}
	case "assignedOrg":
		if ctx.Job.AssignedOrgID == nil || *ctx.Job.AssignedOrgID == "" {
			return fail("job is not assigned to an organization", nil)
		}
	case "hasAssignment":
		if ctx.ActiveAssignments <= 0 {
			return fail("book a crew first", nil)
		}
	case "formSubmitted":
		stageScope := g.Scope != nil && *g.Scope == "stage"
		found := false
		for _, f := range ctx.Forms {
			if f.TemplateKey == g.Form && (!stageScope || ms(f.SubmittedAt) >= ms(ctx.Job.StageEnteredAt)) {
				found = true
				break
			}
		}
		if !found {
			suffix := ""
			if stageScope {
				suffix = " in this stage"
			}
			return fail(fmt.Sprintf("form '%s' has not been submitted%s", g.Form, suffix), map[string]any{"form": g.Form})
		}
	case "attachments":
		stageScope := g.Scope != nil && *g.Scope == "stage"
		have := 0
		for _, a := range ctx.Attachments {
			if (g.Kind == nil || a.Kind == *g.Kind) && (g.Tag == nil || contains(a.Tags, *g.Tag)) &&
				(!stageScope || ms(a.StoredAt) >= ms(ctx.Job.StageEnteredAt)) {
				have++
			}
		}
		min := 0
		if g.Min != nil {
			min = *g.Min
		}
		if have >= min {
			return nil
		}
		what := "attachment"
		if g.Kind != nil {
			what = *g.Kind
		}
		if g.Tag != nil && *g.Tag != "" {
			what += " tagged '" + *g.Tag + "'"
		}
		details := map[string]any{"required": min, "have": have}
		if g.Kind != nil {
			details["kind"] = *g.Kind
		}
		if g.Tag != nil {
			details["tag"] = *g.Tag
		}
		return fail(fmt.Sprintf("needs %d %s(s), has %d", min, what, have), details)
	case "dependenciesComplete":
		cancelled, waiting := []string{}, []string{}
		for _, d := range ctx.Dependencies {
			if d.Category == CategoryCancelled {
				cancelled = append(cancelled, d.Number)
			}
			if d.Category == CategoryOpen || d.Category == CategoryActive {
				waiting = append(waiting, d.Number)
			}
		}
		if len(cancelled) == 0 && len(waiting) == 0 {
			return nil
		}
		var parts []string
		if len(waiting) > 0 {
			parts = append(parts, "waiting on "+strings.Join(waiting, ", "))
		}
		if len(cancelled) > 0 {
			parts = append(parts, strings.Join(cancelled, ", ")+" cancelled (remove or replace the dependency)")
		}
		return fail(strings.Join(parts, "; "), map[string]any{"waiting": waiting, "cancelled": cancelled})
	case "childrenComplete":
		open := []string{}
		done := 0
		for _, c := range ctx.Children {
			if g.JobTypes != nil && !contains(g.JobTypes, c.JobType) {
				continue
			}
			if c.Category == CategoryOpen || c.Category == CategoryActive {
				open = append(open, c.Number)
			}
			if c.Category == CategoryDone {
				done++
			}
		}
		min := 1
		if g.Min != nil {
			min = *g.Min
		}
		if len(open) > 0 {
			shown := open
			if len(shown) > 5 {
				shown = shown[:5]
			}
			more := ""
			if len(open) > 5 {
				more = "…"
			}
			return fail(fmt.Sprintf("%d child job(s) still open: %s%s", len(open), strings.Join(shown, ", "), more), map[string]any{"open": open, "done": done})
		}
		if done < min {
			return fail(fmt.Sprintf("needs %d completed child job(s), has %d", min, done), map[string]any{"open": open, "done": done, "required": min})
		}
	case "usageRecorded":
		min := 1
		if g.Min != nil {
			min = *g.Min
		}
		have := 0
		for _, u := range ctx.Usage {
			if u.Status != "rejected" && (g.Kind == nil || u.Kind == *g.Kind) && (g.Code == nil || u.Code == *g.Code) {
				have++
			}
		}
		if have >= min {
			return nil
		}
		what := "time & material"
		if g.Code != nil {
			what = *g.Code
		} else if g.Kind != nil {
			what = *g.Kind
		}
		return fail(fmt.Sprintf("needs %d %s %s, has %d", min, what, plural(min, "entry", "entries"), have), map[string]any{"required": min, "have": have})
	case "usageReviewed":
		pending := 0
		for _, u := range ctx.Usage {
			if u.Status == "submitted" {
				pending++
			}
		}
		if pending > 0 {
			return fail(fmt.Sprintf("%d time & material %s waiting for review", pending, plural(pending, "entry is", "entries are")), map[string]any{"pending": pending})
		}
	}
	return nil
}

// AuthorizationFailure says whether the principal may drive this transition at all (role list + scoping).
func AuthorizationFailure(t Transition, ctx *GuardContext) *GuardFailure {
	p := ctx.Principal
	if !p.HasScope("jobs:transition") {
		return &GuardFailure{Guard: "scope", Message: "your sign-in can't move jobs on", Details: map[string]any{"scope": "jobs:transition"}}
	}
	if p.Role == "admin" {
		return nil
	}
	if t.Roles != nil && !contains(t.Roles, p.Role) {
		return &GuardFailure{Guard: "role", Message: fmt.Sprintf("the %s role can't take this step", strings.ToLower(humanizeKey(p.Role))),
			Details: map[string]any{"roles": t.Roles, "role": p.Role}}
	}
	if p.Role == "contractor" && !sameOrg(ctx.Job.AssignedOrgID, p.OrgID) {
		return &GuardFailure{Guard: "org", Message: "job is not assigned to your organization"}
	}
	if (p.Role == "department_lead" || p.Role == "technician") && len(p.Departments) > 0 {
		if ctx.Job.Department == nil || *ctx.Job.Department == "" || !contains(p.Departments, *ctx.Job.Department) {
			if ctx.Job.Department == nil || *ctx.Job.Department == "" {
				return &GuardFailure{Guard: "department", Message: "this stage belongs to no department, so only the office can move it on", Details: map[string]any{"department": nil}}
			}
			dept := *ctx.Job.Department
			return &GuardFailure{Guard: "department", Message: fmt.Sprintf("this stage belongs to %s", ctx.Labels.Department(dept)),
				Details: map[string]any{"department": dept, "departmentName": ctx.Labels.Department(dept)}}
		}
	}
	return nil
}

func sameOrg(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// EvaluateTransition lists every failing guard for a transition.
func EvaluateTransition(t Transition, ctx *GuardContext) TransitionEvaluation {
	failures := []GuardFailure{}
	if f := AuthorizationFailure(t, ctx); f != nil {
		failures = append(failures, *f)
	}
	for _, g := range t.Guards {
		if f := checkGuard(g, ctx); f != nil {
			failures = append(failures, *f)
		}
	}
	return TransitionEvaluation{Key: t.Key, Name: t.Name, To: t.To, Allowed: len(failures) == 0, Failures: failures}
}

// AvailableTransitions evaluates every transition out of the job's current stage.
func AvailableTransitions(def *Definition, ctx *GuardContext) ([]TransitionEvaluation, error) {
	ts, err := def.TransitionsFrom(ctx.Job.Stage)
	if err != nil {
		return nil, err
	}
	out := make([]TransitionEvaluation, len(ts))
	for i, t := range ts {
		out[i] = EvaluateTransition(t, ctx)
	}
	return out, nil
}

// FindTransition finds a transition by key among those leaving the stage.
func FindTransition(def *Definition, stage, key string) (*Transition, error) {
	ts, err := def.TransitionsFrom(stage)
	if err != nil {
		return nil, err
	}
	for i := range ts {
		if ts[i].Key == key {
			return &ts[i], nil
		}
	}
	return nil, nil
}
