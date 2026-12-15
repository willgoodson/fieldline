package workflow

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
)

// Workflow definitions are data, edited by admins and stored as versioned JSON (src/workflow/definition.ts). A
// definition is a state machine of stages (each owned by a department) plus transitions guarded by rules and
// carrying side-effect actions.

// Roles is every client role, in the order of the TypeScript ROLES.
var Roles = []string{"admin", "dispatcher", "department_lead", "technician", "contractor", "service", "read_only"}

// Stage category values.
const (
	CategoryOpen      = "open"
	CategoryActive    = "active"
	CategoryDone      = "done"
	CategoryCancelled = "cancelled"
)

// Stage is one state of a workflow.
type Stage struct {
	Key         string   `json:"key"`
	Name        string   `json:"name"`
	Category    string   `json:"category"`
	Department  *string  `json:"department,omitempty"`
	SLAHours    *float64 `json:"slaHours,omitempty"`
	Description *string  `json:"description,omitempty"`
}

// Guard is a rule a transition checks. Which fields are used depends on Type (requiredFields, requiredInput,
// noOpenHolds, tasksComplete, fieldIn, hasLocation, assignedOrg, hasAssignment, formSubmitted, attachments,
// dependenciesComplete, childrenComplete, usageRecorded, usageReviewed).
type Guard struct {
	Type       string   `json:"type"`
	Fields     []string `json:"fields,omitempty"`
	HoldTypes  []string `json:"holdTypes,omitempty"`
	Scope      *string  `json:"scope,omitempty"`
	Department *string  `json:"department,omitempty"`
	Field      string   `json:"field,omitempty"`
	Values     []any    `json:"values,omitempty"`
	Form       string   `json:"form,omitempty"`
	Min        *int     `json:"min,omitempty"`
	Kind       *string  `json:"kind,omitempty"`
	Tag        *string  `json:"tag,omitempty"`
	Code       *string  `json:"code,omitempty"`
	JobTypes   []string `json:"jobTypes,omitempty"`
}

// NotifyTo is a notify action's audience. Raw keeps the object as it was written, for the job.notified event.
type NotifyTo struct {
	AssignedCrew bool
	Departments  []string
	Roles        []string
	Raw          json.RawMessage
}

// UnmarshalJSON decodes the audience and keeps the original object.
func (n *NotifyTo) UnmarshalJSON(b []byte) error {
	var v struct {
		AssignedCrew *bool    `json:"assignedCrew"`
		Departments  []string `json:"departments"`
		Roles        []string `json:"roles"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	n.AssignedCrew = v.AssignedCrew != nil && *v.AssignedCrew
	n.Departments, n.Roles = v.Departments, v.Roles
	n.Raw = append(json.RawMessage(nil), b...)
	return nil
}

// MarshalJSON writes the audience as it was written.
func (n NotifyTo) MarshalJSON() ([]byte, error) {
	if n.Raw != nil {
		return n.Raw, nil
	}
	m := map[string]any{}
	if n.AssignedCrew {
		m["assignedCrew"] = true
	}
	if len(n.Departments) > 0 {
		m["departments"] = n.Departments
	}
	if len(n.Roles) > 0 {
		m["roles"] = n.Roles
	}
	return json.Marshal(m)
}

// ChildSpec is one child job a createChildJobs action makes.
type ChildSpec struct {
	Key       string   `json:"key"`
	JobType   string   `json:"jobType"`
	Title     string   `json:"title"`
	DependsOn []string `json:"dependsOn,omitempty"`
	Priority  *string  `json:"priority,omitempty"`
}

// Action is a side effect of a transition (or of job creation). Type is createTask, addHold, clearHolds,
// cancelOpenTasks, send, notify or createChildJobs.
type Action struct {
	Type string `json:"type"`
	// createTask
	Department  string   `json:"department,omitempty"`
	Title       string   `json:"title,omitempty"`
	Description *string  `json:"description,omitempty"`
	DueInHours  *float64 `json:"dueInHours,omitempty"`
	// addHold
	HoldType             string   `json:"holdType,omitempty"`
	Reason               *string  `json:"reason,omitempty"`
	OwnerDepartment      *string  `json:"ownerDepartment,omitempty"`
	ExpectedClearInHours *float64 `json:"expectedClearInHours,omitempty"`
	// clearHolds
	HoldTypes []string `json:"holdTypes,omitempty"`
	Note      *string  `json:"note,omitempty"`
	// send, notify (target optional there)
	Target *string `json:"target,omitempty"`
	// notify
	To      *NotifyTo `json:"to,omitempty"`
	Message string    `json:"message,omitempty"`
	Urgent  *bool     `json:"urgent,omitempty"`
	// createChildJobs
	Jobs []ChildSpec `json:"jobs,omitempty"`
}

// Transition moves a job from one stage to another.
type Transition struct {
	Key  string `json:"key"`
	Name string `json:"name"`
	// From lists source stages; "*" means any stage whose category is open or active.
	From        []string `json:"from"`
	To          string   `json:"to"`
	Roles       []string `json:"roles,omitempty"`
	Guards      []Guard  `json:"guards,omitempty"`
	Actions     []Action `json:"actions,omitempty"`
	Description *string  `json:"description,omitempty"`
	// OnBooking runs the transition by itself when a crew is booked on the job and its guards pass, so booking a crew
	// and "scheduling" the job are one action.
	OnBooking bool `json:"onBooking,omitempty"`
}

// Definition is a workflow version's state machine.
type Definition struct {
	InitialStage string       `json:"initialStage"`
	Stages       []Stage      `json:"stages"`
	Transitions  []Transition `json:"transitions"`
	// OnCreate actions run once when a job is created.
	OnCreate []Action `json:"onCreate,omitempty"`
}

// ParseDefinition decodes a stored (already validated) definition.
func ParseDefinition(raw []byte) (*Definition, error) {
	var d Definition
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil, fmt.Errorf("workflow definition: %w", err)
	}
	return &d, nil
}

// IsTerminal reports whether a stage category ends a job.
func IsTerminal(category string) bool {
	return category == CategoryDone || category == CategoryCancelled
}

// StageOf finds a stage by key.
func (d *Definition) StageOf(key string) (*Stage, error) {
	for i := range d.Stages {
		if d.Stages[i].Key == key {
			return &d.Stages[i], nil
		}
	}
	return nil, fmt.Errorf("stage '%s' not in workflow", key)
}

// TransitionsFrom is the transitions whose source includes the given stage.
func (d *Definition) TransitionsFrom(stageKey string) ([]Transition, error) {
	stage, err := d.StageOf(stageKey)
	if err != nil {
		return nil, err
	}
	out := []Transition{}
	for _, t := range d.Transitions {
		if contains(t.From, stageKey) || (contains(t.From, "*") && !IsTerminal(stage.Category)) {
			out = append(out, t)
		}
	}
	return out, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Problem is one validation finding: a JSON pointer and a message.
type Problem struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// ValidateDefinition is structural and semantic validation. knownDepartments and knownJobTypes let callers check
// references against the database (nil skips the check).
func ValidateDefinition(def any, knownDepartments, knownJobTypes map[string]bool) []Problem {
	if problems := validateShape(def); len(problems) > 0 {
		return problems
	}
	raw, err := json.Marshal(def)
	if err != nil {
		return []Problem{{Path: "/", Message: "invalid"}}
	}
	d, err := ParseDefinition(raw)
	if err != nil {
		return []Problem{{Path: "/", Message: "invalid"}}
	}
	problems := []Problem{}
	stageKeys := map[string]bool{}
	for i, s := range d.Stages {
		if stageKeys[s.Key] {
			problems = append(problems, Problem{fmt.Sprintf("/stages/%d/key", i), fmt.Sprintf("duplicate stage '%s'", s.Key)})
		}
		stageKeys[s.Key] = true
		if s.Department != nil && knownDepartments != nil && !knownDepartments[*s.Department] {
			problems = append(problems, Problem{fmt.Sprintf("/stages/%d/department", i), fmt.Sprintf("unknown department '%s'", *s.Department)})
		}
	}
	var initial *Stage
	for i := range d.Stages {
		if d.Stages[i].Key == d.InitialStage {
			initial = &d.Stages[i]
			break
		}
	}
	if initial == nil {
		problems = append(problems, Problem{"/initialStage", fmt.Sprintf("initial stage '%s' is not defined", d.InitialStage)})
	} else if IsTerminal(initial.Category) {
		problems = append(problems, Problem{"/initialStage", "initial stage cannot be terminal"})
	}
	hasDone := false
	for _, s := range d.Stages {
		if s.Category == CategoryDone {
			hasDone = true
		}
	}
	if !hasDone {
		problems = append(problems, Problem{"/stages", "at least one stage must have category 'done'"})
	}

	checkActions := func(actions []Action, base string) {
		for j, a := range actions {
			dept := ""
			switch a.Type {
			case "createTask":
				dept = a.Department
			case "addHold":
				if a.OwnerDepartment != nil {
					dept = *a.OwnerDepartment
				}
			}
			if dept != "" && knownDepartments != nil && !knownDepartments[dept] {
				problems = append(problems, Problem{fmt.Sprintf("%s/%d", base, j), fmt.Sprintf("unknown department '%s'", dept)})
			}
			if a.Type == "notify" {
				if !a.To.AssignedCrew && len(a.To.Departments) == 0 && len(a.To.Roles) == 0 {
					problems = append(problems, Problem{fmt.Sprintf("%s/%d/to", base, j), "notify needs at least one audience: assignedCrew, departments or roles"})
				}
				for _, dd := range a.To.Departments {
					if knownDepartments != nil && !knownDepartments[dd] {
						problems = append(problems, Problem{fmt.Sprintf("%s/%d/to/departments", base, j), fmt.Sprintf("unknown department '%s'", dd)})
					}
				}
			}
			if a.Type == "createChildJobs" {
				seen := map[string]bool{}
				for k, c := range a.Jobs {
					at := fmt.Sprintf("%s/%d/jobs/%d", base, j, k)
					if seen[c.Key] {
						problems = append(problems, Problem{at + "/key", fmt.Sprintf("duplicate child key '%s'", c.Key)})
					}
					for _, dd := range c.DependsOn {
						if !seen[dd] {
							problems = append(problems, Problem{at + "/dependsOn", fmt.Sprintf("'%s' must be an earlier child in this list", dd)})
						}
					}
					if knownJobTypes != nil && !knownJobTypes[c.JobType] {
						problems = append(problems, Problem{at + "/jobType", fmt.Sprintf("unknown job type '%s'", c.JobType)})
					}
					seen[c.Key] = true
				}
			}
		}
	}
	checkActions(d.OnCreate, "/onCreate")

	transitionKeys := map[string]bool{}
	for i, t := range d.Transitions {
		base := fmt.Sprintf("/transitions/%d", i)
		if transitionKeys[t.Key] {
			problems = append(problems, Problem{base + "/key", fmt.Sprintf("duplicate transition '%s'", t.Key)})
		}
		transitionKeys[t.Key] = true
		if !stageKeys[t.To] {
			problems = append(problems, Problem{base + "/to", fmt.Sprintf("unknown stage '%s'", t.To)})
		}
		for j, f := range t.From {
			if f != "*" && !stageKeys[f] {
				problems = append(problems, Problem{fmt.Sprintf("%s/from/%d", base, j), fmt.Sprintf("unknown stage '%s'", f)})
			}
		}
		if contains(t.From, "*") && len(t.From) > 1 {
			problems = append(problems, Problem{base + "/from", "'*' must be the only source stage"})
		}
		for j, g := range t.Guards {
			if g.Type == "tasksComplete" && g.Department != nil && knownDepartments != nil && !knownDepartments[*g.Department] {
				problems = append(problems, Problem{fmt.Sprintf("%s/guards/%d", base, j), fmt.Sprintf("unknown department '%s'", *g.Department)})
			}
		}
		checkActions(t.Actions, base+"/actions")
	}

	// Every non-initial stage should be reachable by some transition.
	targets := map[string]bool{}
	for _, t := range d.Transitions {
		targets[t.To] = true
	}
	for i, s := range d.Stages {
		if s.Key != d.InitialStage && !targets[s.Key] {
			problems = append(problems, Problem{fmt.Sprintf("/stages/%d", i), fmt.Sprintf("stage '%s' is unreachable", s.Key)})
		}
	}
	return problems
}

// ---------------------------------------------------------------------------
// Structural validation: the TypeBox WorkflowDefinition schema, checked like Ajv with allErrors, with Ajv's
// instancePath and message wording.
// ---------------------------------------------------------------------------

type kind int

const (
	kObject kind = iota
	kArray
	kString
	kNumber
	kInteger
	kBoolean
	kUnknown
	kLiterals // union of string literals: anyOf of consts
	kUnion    // union of objects, picked by the "type" property
)

type prop struct {
	name     string
	s        *schema
	optional bool
}

type schema struct {
	kind     kind
	props    []prop
	items    *schema
	minItems int
	pattern  *regexp.Regexp
	maxLen   int // 0: none
	minLen   int
	exMin    *float64 // exclusiveMinimum
	min      *float64 // minimum
	literals []string
	branches []*schema
}

var keyRe = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

func f64(v float64) *float64 { return &v }

var (
	sKey      = &schema{kind: kString, pattern: keyRe, maxLen: 64}
	sString   = &schema{kind: kString}
	sName     = &schema{kind: kString, minLen: 1}
	sBool     = &schema{kind: kBoolean}
	sUnknown  = &schema{kind: kUnknown}
	sPosNum   = &schema{kind: kNumber, exMin: f64(0)}
	sKeys     = &schema{kind: kArray, items: sKey}
	sStrings  = &schema{kind: kArray, items: sString}
	sRole     = &schema{kind: kLiterals, literals: Roles}
	sScope    = &schema{kind: kLiterals, literals: []string{"stage", "job"}}
	sCategory = &schema{kind: kLiterals, literals: []string{CategoryOpen, CategoryActive, CategoryDone, CategoryCancelled}}
	sAttKind  = &schema{kind: kLiterals, literals: []string{"photo", "document", "redline", "as_built", "signature", "other"}}
	sUsage    = &schema{kind: kLiterals, literals: []string{"labor", "material", "equipment", "unit"}}
	sPriority = &schema{kind: kLiterals, literals: []string{"emergency", "high", "normal", "low"}}
)

func lit(v string) *schema { return &schema{kind: kLiterals, literals: []string{v}} }

func obj(props ...prop) *schema       { return &schema{kind: kObject, props: props} }
func req(name string, s *schema) prop { return prop{name: name, s: s} }
func opt(name string, s *schema) prop { return prop{name: name, s: s, optional: true} }
func arr(items *schema, minItems int) *schema {
	return &schema{kind: kArray, items: items, minItems: minItems}
}

var defShape = buildShape()

func buildShape() *schema {
	nonEmptyStrings := arr(sName, 1)
	stage := obj(
		req("key", sKey), req("name", sName), req("category", sCategory),
		opt("department", sKey), opt("slaHours", sPosNum), opt("description", sString),
	)
	guards := &schema{kind: kUnion, branches: []*schema{
		obj(req("type", lit("requiredFields")), req("fields", nonEmptyStrings)),
		obj(req("type", lit("requiredInput")), req("fields", nonEmptyStrings)),
		obj(req("type", lit("noOpenHolds")), opt("holdTypes", sKeys)),
		obj(req("type", lit("tasksComplete")), opt("scope", sScope), opt("department", sKey)),
		obj(req("type", lit("fieldIn")), req("field", sName), req("values", arr(sUnknown, 1))),
		obj(req("type", lit("hasLocation"))),
		obj(req("type", lit("assignedOrg"))),
		obj(req("type", lit("hasAssignment"))),
		obj(req("type", lit("formSubmitted")), req("form", sKey), opt("scope", sScope)),
		obj(req("type", lit("attachments")), req("min", &schema{kind: kInteger, min: f64(1)}),
			opt("kind", sAttKind), opt("tag", sName), opt("scope", sScope)),
		obj(req("type", lit("dependenciesComplete"))),
		obj(req("type", lit("childrenComplete")), opt("jobTypes", arr(sKey, 1)),
			opt("min", &schema{kind: kInteger, min: f64(0)})),
		obj(req("type", lit("usageRecorded")), opt("kind", sUsage), opt("code", sName),
			opt("min", &schema{kind: kInteger, min: f64(1)})),
		obj(req("type", lit("usageReviewed"))),
	}}
	child := obj(req("key", sKey), req("jobType", sKey), req("title", sName), opt("dependsOn", sKeys), opt("priority", sPriority))
	actions := &schema{kind: kUnion, branches: []*schema{
		obj(req("type", lit("createTask")), req("department", sKey), req("title", sName), opt("description", sString), opt("dueInHours", sPosNum)),
		obj(req("type", lit("addHold")), req("holdType", sKey), opt("reason", sString), opt("ownerDepartment", sKey),
			opt("expectedClearInHours", sPosNum)),
		obj(req("type", lit("clearHolds")), opt("holdTypes", sKeys), opt("note", sString)),
		obj(req("type", lit("cancelOpenTasks"))),
		obj(req("type", lit("send")), req("target", sKey), opt("note", sString)),
		obj(req("type", lit("notify")),
			req("to", obj(opt("assignedCrew", sBool), opt("departments", sKeys), opt("roles", sStrings))),
			req("message", sName), opt("urgent", sBool), opt("target", sKey)),
		obj(req("type", lit("createChildJobs")), req("jobs", arr(child, 1))),
	}}
	transition := obj(
		req("key", sKey), req("name", sName), req("from", arr(sName, 1)), req("to", sKey),
		opt("roles", arr(sRole, 1)), opt("guards", &schema{kind: kArray, items: guards}),
		opt("actions", &schema{kind: kArray, items: actions}), opt("description", sString), opt("onBooking", sBool),
	)
	return obj(
		req("initialStage", sKey), req("stages", arr(stage, 2)), req("transitions", arr(transition, 1)),
		opt("onCreate", &schema{kind: kArray, items: actions}),
	)
}

func validateShape(def any) []Problem {
	var out []Problem
	checkShape(defShape, def, "", &out)
	return out
}

func add(out *[]Problem, path, msg string) {
	if path == "" {
		path = "/"
	}
	*out = append(*out, Problem{Path: path, Message: msg})
}

func typeName(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	}
	return "number"
}

func isNumber(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	}
	return 0, false
}

func jsLength(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func checkShape(s *schema, v any, path string, out *[]Problem) {
	switch s.kind {
	case kUnknown:
	case kString:
		str, ok := v.(string)
		if !ok {
			add(out, path, "must be string")
			return
		}
		if s.maxLen > 0 && jsLength(str) > s.maxLen {
			add(out, path, fmt.Sprintf("must NOT have more than %d characters", s.maxLen))
		}
		if s.minLen > 0 && jsLength(str) < s.minLen {
			add(out, path, fmt.Sprintf("must NOT have fewer than %d characters", s.minLen))
		}
		if s.pattern != nil && !s.pattern.MatchString(str) {
			add(out, path, fmt.Sprintf("must match pattern \"%s\"", s.pattern.String()))
		}
	case kBoolean:
		if _, ok := v.(bool); !ok {
			add(out, path, "must be boolean")
		}
	case kNumber, kInteger:
		n, ok := isNumber(v)
		if !ok {
			if s.kind == kInteger {
				add(out, path, "must be integer")
			} else {
				add(out, path, "must be number")
			}
			return
		}
		if s.kind == kInteger && n != math.Trunc(n) {
			add(out, path, "must be integer") // Ajv goes on to the range keywords
		}
		if s.exMin != nil && !(n > *s.exMin) {
			add(out, path, fmt.Sprintf("must be > %v", *s.exMin))
		}
		if s.min != nil && !(n >= *s.min) {
			add(out, path, fmt.Sprintf("must be >= %v", *s.min))
		}
	case kLiterals:
		str, ok := v.(string)
		if ok && contains(s.literals, str) {
			return
		}
		if len(s.literals) == 1 {
			add(out, path, "must be equal to constant")
			return
		}
		for range s.literals {
			add(out, path, "must be equal to constant")
		}
		add(out, path, "must match a schema in anyOf")
	case kArray:
		a, ok := v.([]any)
		if !ok {
			add(out, path, "must be array")
			return
		}
		if len(a) < s.minItems {
			add(out, path, fmt.Sprintf("must NOT have fewer than %d items", s.minItems))
		}
		if s.items != nil {
			for i, item := range a {
				checkShape(s.items, item, fmt.Sprintf("%s/%d", path, i), out)
			}
		}
	case kUnion:
		// Ajv anyOf with allErrors: a failed union reports every branch's errors, then the anyOf error itself.
		var all []Problem
		for _, b := range s.branches {
			var tmp []Problem
			checkShape(b, v, path, &tmp)
			if len(tmp) == 0 {
				return
			}
			all = append(all, tmp...)
		}
		*out = append(*out, all...)
		add(out, path, "must match a schema in anyOf")
	case kObject:
		m, ok := v.(map[string]any)
		if !ok {
			add(out, path, "must be object")
			return
		}
		for _, p := range s.props {
			if _, has := m[p.name]; !p.optional && !has {
				add(out, path, fmt.Sprintf("must have required property '%s'", p.name))
			}
		}
		known := map[string]*prop{}
		for i := range s.props {
			known[s.props[i].name] = &s.props[i]
		}
		extras := make([]string, 0)
		for k := range m {
			if known[k] == nil {
				extras = append(extras, k)
			}
		}
		for range extras {
			add(out, path, "must NOT have additional properties")
		}
		for _, p := range s.props {
			if pv, has := m[p.name]; has {
				checkShape(p.s, pv, path+"/"+escapePointer(p.name), out)
			}
		}
	}
}

func escapePointer(s string) string {
	return strings.NewReplacer("~", "~0", "/", "~1").Replace(s)
}
