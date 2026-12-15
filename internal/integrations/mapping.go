package integrations

// The configurable inbound adapter. An integration's config says, per message type, which ordinary job operations a
// message turns into and where each value comes from. Values are expressions in the product's mapping language
// (internal/transforms, expr.go), evaluated against:
//
//	message   the whole JSON body the sender posted
//	data      its `data` object (or what the envelope says)
//	settings  the integration's own named values (job type per order type, hold type, ...)
//	job       the job the earlier steps matched or created (API shape), or null
//	<let>     each named value under `let`, in order
//	<as>      each step's outcome, for steps that set `as`
//
// Config shape:
//
//	{
//	  "preset":   "bss",                                  // the template it started from (informational)
//	  "envelope": {"type": "message.type", "data": "message.data"},   // optional
//	  "settings": {"system": "bss", ...},
//	  "messages": [{
//	    "type": "service_order.created", "description": "...",
//	    "fields": [{"path": "orderId", "type": "string", "required": true}],
//	    "let":    [{"name": "jobType", "value": "settings.jobTypes[data.orderType]"}],
//	    "steps":  [{"op": "upsertJob", "externalId": "data.orderId", ...}],
//	    "result": {"action": "order.created ? 'created' : 'updated'"}
//	  }]
//	}
//
// Compiling a config is also its validation: every problem comes back with a path and a plain sentence.

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/willgoodson/fieldline/internal/transforms"
)

// Problem is one thing wrong with a config.
type Problem struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

type fieldKind int

const (
	kExpr   fieldKind = iota // an expression
	kChoice                  // one of a fixed list (not an expression)
	kMap                     // an object of name -> expression
	kBool                    // true / false
)

type opField struct {
	name     string
	kind     fieldKind
	required bool
	choices  []string // kChoice: the first is the default
	keys     []string // kMap: allowed keys (nil = any)
	help     string
}

type opSpec struct {
	Op    string
	Label string
	// NeedsJob: the step acts on the job an earlier step matched. SetsJob: the step matches or creates one.
	NeedsJob, SetsJob bool
	fields            []opField
}

// jobFields are the job fields a mapping may set (the same names as in the API).
var jobFields = []string{"title", "description", "priority", "address", "location", "assignedOrgId", "parentId", "siteContact"}

var (
	fWhen    = opField{name: "when", kind: kExpr, help: "run this step only when the expression is true"}
	fSystem  = opField{name: "system", kind: kExpr, help: "external system name; defaults to settings.system, then the integration key"}
	fRefused = opField{name: "onRefused", kind: kChoice, choices: []string{"fail", "continue"}, help: "when the job refuses the change (a guard, a closed job): fail the message, or carry on"}
	fMissing = []opField{
		{name: "ifMissing", kind: kChoice, choices: []string{"ignore", "fail", "continue"}},
		{name: "missingReason", kind: kExpr},
		{name: "ifClosed", kind: kChoice, choices: []string{"continue", "ignore"}},
		{name: "closedReason", kind: kExpr},
	}
)

// opSpecs lists the operations a message can run, in the order the editor offers them.
var opSpecs = []*opSpec{
	{Op: "upsertJob", Label: "Create or update job", SetsJob: true, fields: []opField{
		fSystem, {name: "externalId", kind: kExpr, required: true}, {name: "jobType", kind: kExpr, required: true},
		{name: "set", kind: kMap, required: true, keys: jobFields}, {name: "customData", kind: kExpr}, {name: "snapshot", kind: kExpr},
		{name: "ifClosed", kind: kChoice, choices: []string{"ignore", "fail"}}, {name: "closedReason", kind: kExpr},
	}},
	{Op: "findJob", Label: "Find job", SetsJob: true, fields: append([]opField{
		{name: "by", kind: kChoice, choices: []string{"externalRef", "number"}}, fSystem, {name: "externalId", kind: kExpr}, {name: "number", kind: kExpr},
	}, fMissing...)},
	{Op: "updateRef", Label: "Update external ref snapshot", SetsJob: true, fields: append([]opField{
		fSystem, {name: "externalId", kind: kExpr, required: true}, {name: "snapshot", kind: kExpr, required: true},
	}, fMissing...)},
	{Op: "linkRef", Label: "Attach external ref", NeedsJob: true, fields: []opField{
		fSystem, {name: "externalId", kind: kExpr, required: true}, {name: "snapshot", kind: kExpr},
	}},
	{Op: "updateJob", Label: "Update job fields", NeedsJob: true, fields: []opField{
		{name: "set", kind: kMap, keys: jobFields}, {name: "customData", kind: kExpr},
		{name: "unknownCustomFields", kind: kChoice, choices: []string{"keep", "drop"}}, fRefused,
	}},
	{Op: "transition", Label: "Run workflow step", NeedsJob: true, fields: []opField{
		{name: "transition", kind: kExpr, required: true}, {name: "input", kind: kExpr}, {name: "comment", kind: kExpr}, fRefused,
	}},
	{Op: "cancel", Label: "Cancel job", NeedsJob: true, fields: []opField{
		{name: "transition", kind: kExpr}, {name: "reason", kind: kExpr}, {name: "reasonField", kind: kExpr}, fRefused,
	}},
	{Op: "addHold", Label: "Add hold", NeedsJob: true, fields: []opField{
		{name: "holdType", kind: kExpr, required: true}, {name: "reason", kind: kExpr}, {name: "ownerDepartment", kind: kExpr}, {name: "expectedClearAt", kind: kExpr}, fRefused,
	}},
	{Op: "clearHold", Label: "Clear hold", NeedsJob: true, fields: []opField{
		{name: "holdTypes", kind: kExpr, required: true}, {name: "note", kind: kExpr}, fRefused,
	}},
	{Op: "addNote", Label: "Add note", NeedsJob: true, fields: []opField{
		{name: "text", kind: kExpr, required: true}, {name: "visibility", kind: kChoice, choices: []string{"everyone", "office"}},
	}},
	{Op: "createTask", Label: "Create task", NeedsJob: true, fields: []opField{
		{name: "department", kind: kExpr, required: true}, {name: "title", kind: kExpr, required: true}, {name: "description", kind: kExpr},
		{name: "skipIfOpen", kind: kBool},
	}},
	{Op: "completeTasks", Label: "Complete tasks", NeedsJob: true, fields: []opField{{name: "title", kind: kExpr, required: true}}},
	{Op: "stop", Label: "Stop", fields: []opField{
		{name: "status", kind: kChoice, choices: []string{"ignored", "processed"}}, {name: "reason", kind: kExpr}, {name: "result", kind: kMap},
	}},
}

func findOp(op string) *opSpec {
	for _, s := range opSpecs {
		if s.Op == op {
			return s
		}
	}
	return nil
}

func opNames() []string {
	out := make([]string, len(opSpecs))
	for i, s := range opSpecs {
		out[i] = s.Op
	}
	return out
}

// fieldTypes a message's expected field may have.
var fieldTypes = []string{"string", "number", "boolean", "object", "array", "any"}

// reserved names expressions always see.
var reserved = []string{"message", "data", "settings", "job"}

var (
	nameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	pathRe = regexp.MustCompile(`^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$`)
)

// FieldDef is a field a message is expected to carry, checked before anything runs.
type FieldDef struct {
	Path     string `json:"path"`
	Type     string `json:"type"`
	Required bool   `json:"required,omitempty"`
}

type cLet struct {
	name string
	expr *transforms.Expr
}

type cStep struct {
	index   int
	spec    *opSpec
	as      string
	exprs   map[string]*transforms.Expr
	choices map[string]string
	maps    map[string]map[string]*transforms.Expr
	bools   map[string]bool
}

// choice is the value of a fixed-choice field, or its default.
func (s *cStep) choice(name string) string {
	if v, ok := s.choices[name]; ok {
		return v
	}
	for _, f := range s.spec.fields {
		if f.name == name && len(f.choices) > 0 {
			return f.choices[0]
		}
	}
	return ""
}

type cMessage struct {
	Type        string
	Description string
	fields      []FieldDef
	lets        []cLet
	steps       []*cStep
	result      map[string]*transforms.Expr
}

// compiled is a config ready to run.
type compiled struct {
	Preset   string
	envType  *transforms.Expr
	envData  *transforms.Expr
	settings map[string]any
	messages []*cMessage
}

func (c *compiled) message(typ string) *cMessage {
	for _, m := range c.messages {
		if m.Type == typ {
			return m
		}
	}
	return nil
}

type compiler struct {
	problems []Problem
}

func (c *compiler) add(path, format string, args ...any) {
	c.problems = append(c.problems, Problem{Path: path, Message: fmt.Sprintf(format, args...)})
}

// exprSource reads an expression field: a JSON string is the expression; a number, boolean or null is a constant.
func (c *compiler) expr(path, where string, raw json.RawMessage, names []string) *transforms.Expr {
	var src string
	if err := json.Unmarshal(raw, &src); err != nil {
		var v any
		if json.Unmarshal(raw, &v) != nil {
			c.add(path, "%s: not valid JSON", where)
			return nil
		}
		switch v.(type) {
		case float64, bool, nil:
			src = string(raw)
		default:
			c.add(path, "%s: must be an expression in a string, e.g. \"data.orderId\" or \"'fixed text'\"", where)
			return nil
		}
	}
	e, err := transforms.CompileExpr(src, names)
	if err != nil {
		c.add(path, "%s: %v", where, err)
		return nil
	}
	return e
}

func objectKeys(raw json.RawMessage) (map[string]json.RawMessage, []string, bool) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return nil, nil, false
	}
	// Document order, so problems are listed in the order the admin wrote things.
	keys := make([]string, 0, len(m))
	for _, kv := range transforms.Members(raw) {
		keys = append(keys, kv.K)
	}
	return m, keys, true
}

// compileConfig validates a config and prepares it to run. A nil result comes with at least one problem.
func compileConfig(raw json.RawMessage) (*compiled, []Problem) {
	c := &compiler{}
	out := &compiled{settings: map[string]any{}}
	top, keys, ok := objectKeys(raw)
	if !ok {
		return nil, []Problem{{Path: "/", Message: "config must be an object"}}
	}
	for _, k := range keys {
		if !slices.Contains([]string{"preset", "envelope", "settings", "messages"}, k) {
			c.add("/"+k, "unknown setting '%s' (use preset, envelope, settings, messages)", k)
		}
	}
	if p, ok := top["preset"]; ok && string(p) != "null" {
		if json.Unmarshal(p, &out.Preset) != nil {
			c.add("/preset", "preset must be text")
		}
	}
	if s, ok := top["settings"]; ok && string(s) != "null" {
		if json.Unmarshal(s, &out.settings) != nil || out.settings == nil {
			c.add("/settings", "settings must be an object of named values")
			out.settings = map[string]any{}
		}
	}
	if env, ok := top["envelope"]; ok && string(env) != "null" {
		m, ks, ok := objectKeys(env)
		if !ok {
			c.add("/envelope", "envelope must be an object like {\"type\": \"message.type\", \"data\": \"message.data\"}")
		}
		for _, k := range ks {
			switch k {
			case "type":
				out.envType = c.expr("/envelope/type", "Message type", m[k], []string{"message"})
			case "data":
				out.envData = c.expr("/envelope/data", "Message data", m[k], []string{"message"})
			default:
				c.add("/envelope/"+k, "unknown envelope setting '%s' (use type, data)", k)
			}
		}
	}
	var msgs []json.RawMessage
	if m, ok := top["messages"]; !ok || json.Unmarshal(m, &msgs) != nil {
		c.add("/messages", "messages must be a list of message types")
	}
	seen := map[string]bool{}
	for i, m := range msgs {
		cm := c.message(fmt.Sprintf("/messages/%d", i), m)
		if cm == nil {
			continue
		}
		if cm.Type != "" && seen[cm.Type] {
			c.add(fmt.Sprintf("/messages/%d/type", i), "message type '%s' is defined twice", cm.Type)
		}
		seen[cm.Type] = true
		out.messages = append(out.messages, cm)
	}
	if len(c.problems) > 0 {
		return nil, c.problems
	}
	return out, nil
}

func (c *compiler) message(path string, raw json.RawMessage) *cMessage {
	m, keys, ok := objectKeys(raw)
	if !ok {
		c.add(path, "each message type must be an object")
		return nil
	}
	cm := &cMessage{}
	for _, k := range keys {
		if !slices.Contains([]string{"type", "description", "fields", "let", "steps", "result"}, k) {
			c.add(path+"/"+k, "unknown setting '%s' (use type, description, fields, let, steps, result)", k)
		}
	}
	if json.Unmarshal(m["type"], &cm.Type) != nil || strings.TrimSpace(cm.Type) == "" {
		c.add(path+"/type", "give the message type: the type the sender puts in its messages")
		cm.Type = ""
	}
	where := fmt.Sprintf("Message '%s'", cm.Type)
	if cm.Type == "" {
		// No type yet: name it by its place, the way the editor lists it.
		n := strings.TrimPrefix(path, "/messages/")
		if i, err := strconv.Atoi(n); err == nil {
			where = fmt.Sprintf("Message type %d", i+1)
		} else {
			where = "A message type"
		}
	}
	if d, ok := m["description"]; ok && json.Unmarshal(d, &cm.Description) != nil {
		c.add(path+"/description", "%s: description must be text", where)
	}
	if f, ok := m["fields"]; ok && string(f) != "null" {
		if json.Unmarshal(f, &cm.fields) != nil {
			c.add(path+"/fields", "%s: fields must be a list of {path, type, required}", where)
		}
		for i, fd := range cm.fields {
			p := fmt.Sprintf("%s/fields/%d", path, i)
			if !pathRe.MatchString(fd.Path) {
				c.add(p+"/path", "%s: expected field %d needs a path like orderId or address.line1", where, i+1)
			}
			if fd.Type == "" {
				cm.fields[i].Type = "any"
			} else if !slices.Contains(fieldTypes, fd.Type) {
				c.add(p+"/type", "%s: field %s: type must be one of %s", where, fd.Path, strings.Join(fieldTypes, ", "))
			}
		}
	}
	names := slices.Clone(reserved)
	if l, ok := m["let"]; ok && string(l) != "null" {
		var lets []struct {
			Name  string          `json:"name"`
			Value json.RawMessage `json:"value"`
		}
		if json.Unmarshal(l, &lets) != nil {
			c.add(path+"/let", "%s: let must be a list of {name, value}", where)
		}
		for i, lt := range lets {
			p := fmt.Sprintf("%s/let/%d", path, i)
			if !nameRe.MatchString(lt.Name) {
				c.add(p+"/name", "%s: value %d needs a name of letters, digits and _ (not starting with a digit)", where, i+1)
				continue
			}
			if slices.Contains(names, lt.Name) {
				c.add(p+"/name", "%s: the name '%s' is already used", where, lt.Name)
				continue
			}
			if lt.Value == nil {
				c.add(p+"/value", "%s: value '%s' needs an expression", where, lt.Name)
				continue
			}
			if e := c.expr(p+"/value", fmt.Sprintf("%s, value '%s'", where, lt.Name), lt.Value, names); e != nil {
				cm.lets = append(cm.lets, cLet{lt.Name, e})
			}
			names = append(names, lt.Name)
		}
	}
	var steps []json.RawMessage
	if s, ok := m["steps"]; !ok || json.Unmarshal(s, &steps) != nil {
		c.add(path+"/steps", "%s: steps must be a list of operations", where)
	} else if len(steps) == 0 {
		c.add(path+"/steps", "%s: add at least one step", where)
	}
	hasJob := false
	for i, s := range steps {
		cs := c.step(fmt.Sprintf("%s/steps/%d", path, i), fmt.Sprintf("%s, step %d", where, i+1), i, s, names, hasJob)
		if cs == nil {
			continue
		}
		hasJob = hasJob || cs.spec.SetsJob
		if cs.as != "" {
			names = append(names, cs.as)
		}
		cm.steps = append(cm.steps, cs)
	}
	if r, ok := m["result"]; ok && string(r) != "null" {
		cm.result = c.exprMap(path+"/result", where+", result", r, nil, names)
	}
	return cm
}

func (c *compiler) exprMap(path, where string, raw json.RawMessage, allowed []string, names []string) map[string]*transforms.Expr {
	m, keys, ok := objectKeys(raw)
	if !ok {
		c.add(path, "%s: must be an object of name: expression", where)
		return nil
	}
	out := map[string]*transforms.Expr{}
	for _, k := range keys {
		if allowed != nil && !slices.Contains(allowed, k) {
			c.add(path+"/"+k, "%s: '%s' can't be set here (use %s)", where, k, strings.Join(allowed, ", "))
			continue
		}
		if strings.TrimSpace(k) == "" {
			c.add(path, "%s: a name is empty", where)
			continue
		}
		if e := c.expr(path+"/"+k, where+"."+k, m[k], names); e != nil {
			out[k] = e
		}
	}
	return out
}

func (c *compiler) step(path, where string, index int, raw json.RawMessage, names []string, hasJob bool) *cStep {
	m, keys, ok := objectKeys(raw)
	if !ok {
		c.add(path, "%s: must be an object with an op", where)
		return nil
	}
	var op string
	_ = json.Unmarshal(m["op"], &op)
	spec := findOp(op)
	if spec == nil {
		c.add(path+"/op", "%s: unknown operation '%s' (use %s)", where, op, strings.Join(opNames(), ", "))
		return nil
	}
	where = fmt.Sprintf("%s (%s)", where, spec.Label)
	cs := &cStep{index: index, spec: spec, exprs: map[string]*transforms.Expr{}, choices: map[string]string{},
		maps: map[string]map[string]*transforms.Expr{}, bools: map[string]bool{}}
	fields := append([]opField{fWhen}, spec.fields...)
	allowed := []string{"op", "as"}
	for _, f := range fields {
		allowed = append(allowed, f.name)
	}
	for _, k := range keys {
		if !slices.Contains(allowed, k) {
			c.add(path+"/"+k, "%s: '%s' is not a setting of this operation (use %s)", where, k, strings.Join(allowed[1:], ", "))
		}
	}
	if a, ok := m["as"]; ok && string(a) != "null" {
		if json.Unmarshal(a, &cs.as) != nil || !nameRe.MatchString(cs.as) {
			c.add(path+"/as", "%s: 'as' needs a name of letters, digits and _", where)
			cs.as = ""
		} else if slices.Contains(names, cs.as) {
			c.add(path+"/as", "%s: the name '%s' is already used", where, cs.as)
			cs.as = ""
		}
	}
	if spec.NeedsJob && !hasJob {
		c.add(path+"/op", "%s: needs a job; add a Find job, Create or update job, or Update external ref step before it", where)
	}
	for _, f := range fields {
		v, present := m[f.name]
		if present && string(v) == "null" && f.kind != kExpr {
			present = false
		}
		if !present {
			if f.required {
				c.add(path+"/"+f.name, "%s: '%s' is required", where, f.name)
			}
			continue
		}
		p := path + "/" + f.name
		switch f.kind {
		case kExpr:
			if e := c.expr(p, where+", "+f.name, v, names); e != nil {
				cs.exprs[f.name] = e
			}
		case kChoice:
			var s string
			if json.Unmarshal(v, &s) != nil || !slices.Contains(f.choices, s) {
				c.add(p, "%s: '%s' must be one of %s", where, f.name, strings.Join(f.choices, ", "))
				continue
			}
			cs.choices[f.name] = s
		case kBool:
			var b bool
			if json.Unmarshal(v, &b) != nil {
				c.add(p, "%s: '%s' must be true or false", where, f.name)
				continue
			}
			cs.bools[f.name] = b
		case kMap:
			if mm := c.exprMap(p, where+", "+f.name, v, f.keys, names); mm != nil {
				cs.maps[f.name] = mm
			}
		}
	}
	// Rules between fields.
	switch spec.Op {
	case "upsertJob":
		if set, ok := cs.maps["set"]; ok && set["title"] == nil {
			c.add(path+"/set/title", "%s: set a title for new jobs", where)
		}
	case "findJob":
		if cs.choice("by") == "externalRef" && cs.exprs["externalId"] == nil {
			c.add(path+"/externalId", "%s: give the externalId to look up", where)
		}
		if cs.choice("by") == "number" && cs.exprs["number"] == nil {
			c.add(path+"/number", "%s: give the job number to look up", where)
		}
	case "updateJob":
		if len(cs.maps["set"]) == 0 && cs.exprs["customData"] == nil {
			c.add(path, "%s: set at least one field or customData", where)
		}
	}
	return cs
}

// sortedKeys of an expression map, so evaluation order (and error messages) are stable.
func sortedKeys(m map[string]*transforms.Expr) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// ValidateConfig checks a config; nil means it is fine.
func ValidateConfig(raw json.RawMessage) []Problem {
	_, problems := compileConfig(raw)
	return problems
}
