package integrations

// Running a message through its integration's mapping. Every operation calls the same job services the REST API
// does, as the integration's own API client, so guards, scoping, events and audit all apply. Operations are
// idempotent where the sender may retry: upserts by external ref, holds that are already on, tasks that are already
// open, notes keyed by the message id. A dry run reads but never writes: it reports what each step would do.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"github.com/willgoodson/fieldline/internal/comments"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/transforms"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// Outcome is what a message did.
type Outcome struct {
	Status string // processed | ignored
	JobID  *string
	Result map[string]any
}

// OpReport is one step of a dry run (or of a run, for the log).
type OpReport struct {
	Step    int            `json:"step"`
	Op      string         `json:"op"`
	Label   string         `json:"label"`
	Status  string         `json:"status"` // run | skipped | stopped | refused | failed
	Summary string         `json:"summary"`
	Values  map[string]any `json:"values,omitempty"`
}

type engine struct {
	ctx       context.Context
	c         jobs.Ctx
	dry       bool
	key       string // integration key: the default external system
	messageID string
	cfg       *compiled
	env       map[string]any
	job       *jobs.Row
	// newJob: in a dry run, the job an upsert would create (it does not exist, so nothing can be read about it).
	newJob  bool
	reports []OpReport
	// Type is the message type as read from the envelope; Values the `let` values, for the dry run.
	Type   *string
	Values map[string]any
	// names caches plain names of job types, departments and stages for step summaries.
	names map[string]string
}

// nameOf is the plain name of a job type or department key for step summaries; the key itself when it has none.
func (e *engine) nameOf(table, key string) string {
	if key == "" {
		return key
	}
	if e.names == nil {
		e.names = map[string]string{}
	}
	k := table + ":" + key
	if n, ok := e.names[k]; ok {
		return n
	}
	name := key
	var n string
	switch table {
	case "job_types", "departments":
		if e.c.DB != nil && e.c.DB.QueryRow(e.ctx, "SELECT name FROM "+table+" WHERE key = $1", key).Scan(&n) == nil && n != "" {
			name = n
		}
	}
	e.names[k] = name
	return name
}

// stageName is the plain name of a stage of the current job's workflow; the key when it has none.
func (e *engine) stageName(key string) string {
	if e.job == nil || key == "" {
		return key
	}
	if key == e.job.Stage && e.job.StageName != "" {
		return e.job.StageName
	}
	if e.names == nil {
		e.names = map[string]string{}
	}
	k := "stage:" + e.job.WorkflowID + ":" + key
	if n, ok := e.names[k]; ok {
		return n
	}
	name := key
	if wf, err := workflow.GetByID(e.ctx, e.c.DB, e.job.WorkflowID); err == nil {
		if def, err := wf.Def(); err == nil {
			for _, st := range def.Stages {
				if st.Key == key && st.Name != "" {
					name = st.Name
				}
			}
		}
	}
	e.names[k] = name
	return name
}

// stop ends a message early with an outcome (an ignore, or a finished branch).
type stop struct{ outcome *Outcome }

func (s *stop) Error() string { return "stop" }

func ignoredOutcome(reason string, jobID *string) *Outcome {
	return &Outcome{Status: "ignored", JobID: jobID, Result: map[string]any{"reason": reason}}
}

func (e *engine) jobID() *string {
	if e.job == nil {
		return nil
	}
	id := e.job.ID
	return &id
}

func (e *engine) setJob(row *jobs.Row) {
	e.job, e.newJob = row, false
	if row == nil {
		e.env["job"] = nil
		return
	}
	var m map[string]any
	b, _ := json.Marshal(jobs.View(row))
	_ = json.Unmarshal(b, &m)
	e.env["job"] = m
}

func invalid(msg string) error { return httpx.BadRequest("invalid_message", msg) }

func mappingFailed(where string, err error) error {
	return httpx.Unprocessable("mapping_failed", fmt.Sprintf("%s: %v", where, err))
}

// run handles one message. The returned outcome is nil only with an error.
func (e *engine) run(payload map[string]any) (*Outcome, error) {
	e.env = map[string]any{"message": payload, "data": nil, "settings": e.cfg.settings, "job": nil}
	e.Values = map[string]any{}
	var typ any = payload["type"]
	if e.cfg.envType != nil {
		v, err := e.cfg.envType.Eval(e.env)
		if err != nil {
			return nil, mappingFailed("Envelope type", err)
		}
		typ = v
	}
	if s, ok := typ.(string); ok {
		e.Type = &s
	}
	if e.Type == nil || *e.Type == "" {
		return nil, invalid("message needs a string `type`")
	}
	var data any = payload["data"]
	if e.cfg.envData != nil {
		v, err := e.cfg.envData.Eval(e.env)
		if err != nil {
			return nil, mappingFailed("Envelope data", err)
		}
		data = v
	}
	dm, ok := data.(map[string]any)
	if !ok {
		return nil, invalid("message needs an object `data`")
	}
	e.env["data"] = dm
	m := e.cfg.message(*e.Type)
	if m == nil {
		return ignoredOutcome(fmt.Sprintf("unhandled message type '%s'", *e.Type), nil), nil
	}
	if err := checkFields(dm, m.fields); err != nil {
		return nil, err
	}
	for _, l := range m.lets {
		v, err := l.expr.Eval(e.env)
		if err != nil {
			return nil, mappingFailed(fmt.Sprintf("value '%s'", l.name), err)
		}
		e.env[l.name] = v
		e.Values[l.name] = v
	}
	for _, s := range m.steps {
		if err := e.step(s); err != nil {
			var st *stop
			if errors.As(err, &st) {
				return st.outcome, nil
			}
			return nil, err
		}
	}
	result, err := e.evalMap(m.result, "result")
	if err != nil {
		return nil, err
	}
	return &Outcome{Status: "processed", JobID: e.jobID(), Result: result}, nil
}

// checkFields checks the fields a message type expects, with the same wording for every integration.
func checkFields(data map[string]any, fields []FieldDef) error {
	for _, f := range fields {
		v, found := workflow.GetPath(data, f.Path)
		name := "data." + f.Path
		if !found || v == nil {
			if f.Required {
				return httpx.Unprocessable("invalid_message", name+" is required")
			}
			continue
		}
		bad := ""
		switch f.Type {
		case "string":
			if s, ok := v.(string); !ok || strings.TrimSpace(s) == "" {
				bad = "a non-empty string"
			}
		case "number":
			if _, ok := v.(float64); !ok {
				bad = "a number"
			}
		case "boolean":
			if _, ok := v.(bool); !ok {
				bad = "true or false"
			}
		case "object":
			if _, ok := v.(map[string]any); !ok {
				bad = "an object"
			}
		case "array":
			if a, ok := v.([]any); !ok || len(a) == 0 {
				bad = "a non-empty array"
			}
		}
		if bad != "" {
			return httpx.Unprocessable("invalid_message", name+" must be "+bad)
		}
	}
	return nil
}

func (e *engine) evalMap(m map[string]*transforms.Expr, where string) (map[string]any, error) {
	out := map[string]any{}
	for _, k := range sortedKeys(m) {
		v, err := m[k].Eval(e.env)
		if err != nil {
			return nil, mappingFailed(where+"."+k, err)
		}
		if v != nil { // entries that come out null are left out
			out[k] = v
		}
	}
	return out, nil
}

// stepRun is one step being run: its compiled form and the values it evaluated (for the report).
type stepRun struct {
	e      *engine
	s      *cStep
	where  string
	values map[string]any
}

func (r *stepRun) eval(name string) (any, error) {
	x := r.s.exprs[name]
	if x == nil {
		return nil, nil
	}
	v, err := x.Eval(r.e.env)
	if err != nil {
		return nil, mappingFailed(r.where+", "+name, err)
	}
	if v != nil {
		r.values[name] = v
	}
	return v, nil
}

// text evaluates a field that must give text; numbers and booleans are written out. "" when absent or null.
func (r *stepRun) text(name string) (string, error) {
	v, err := r.eval(name)
	if err != nil || v == nil {
		return "", err
	}
	switch x := v.(type) {
	case string:
		return x, nil
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64), nil
	case int:
		return strconv.Itoa(x), nil
	case bool:
		return strconv.FormatBool(x), nil
	}
	return "", mappingFailed(r.where+", "+name, fmt.Errorf("must give text, got %s", kindOf(v)))
}

func (r *stepRun) requiredText(name string) (string, error) {
	s, err := r.text(name)
	if err == nil && strings.TrimSpace(s) == "" {
		err = mappingFailed(r.where+", "+name, errors.New("is empty for this message"))
	}
	return s, err
}

func (r *stepRun) textPtr(name string) (*string, error) {
	s, err := r.text(name)
	if err != nil || s == "" {
		return nil, err
	}
	return &s, nil
}

func (r *stepRun) object(name string) (map[string]any, error) {
	v, err := r.eval(name)
	if err != nil || v == nil {
		return nil, err
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, mappingFailed(r.where+", "+name, fmt.Errorf("must give an object, got %s", kindOf(v)))
	}
	return m, nil
}

func (r *stepRun) system() (string, error) {
	s, err := r.text("system")
	if err != nil || s != "" {
		return s, err
	}
	if v, ok := r.e.cfg.settings["system"].(string); ok && v != "" {
		return v, nil
	}
	return r.e.key, nil
}

func kindOf(v any) string {
	switch v.(type) {
	case string:
		return "text"
	case float64, int:
		return "a number"
	case bool:
		return "true/false"
	case []any:
		return "a list"
	case map[string]any:
		return "an object"
	case nil:
		return "null"
	}
	return fmt.Sprintf("%T", v)
}

func rawJSON(v any) json.RawMessage {
	if v == nil {
		return nil
	}
	b, _ := json.Marshal(v)
	return b
}

func (e *engine) report(r *stepRun, status, summary string) {
	e.reports = append(e.reports, OpReport{Step: r.s.index + 1, Op: r.s.spec.Op, Label: r.s.spec.Label, Status: status, Summary: summary, Values: r.values})
}

type refusal struct {
	code    string
	message string
}

// attempt runs a change whose refusal (guards, a closed job) is an expected answer, not a failure.
func attempt(step func() error) (*refusal, error) {
	err := step()
	if err == nil {
		return nil, nil
	}
	var he *httpx.Error
	if errors.As(err, &he) && he.Status >= 400 && he.Status < 500 {
		msg := he.Title
		if raw, ok := he.Details["failures"]; ok {
			var failures []struct {
				Message string `json:"message"`
			}
			if b, e := json.Marshal(raw); e == nil && json.Unmarshal(b, &failures) == nil && len(failures) > 0 {
				parts := make([]string, len(failures))
				for i, f := range failures {
					parts[i] = f.Message
				}
				msg = strings.Join(parts, "; ")
			}
		}
		return &refusal{code: he.Code, message: msg}, nil
	}
	return nil, err
}

// withStep adds which step failed to a refusal the services gave, keeping its code (and details) for the sender.
func withStep(err error, r *stepRun) error {
	var he *httpx.Error
	if !errors.As(err, &he) || he.Status >= 500 {
		return err
	}
	details := map[string]any{}
	for k, v := range he.Details {
		details[k] = v
	}
	details["step"] = r.s.index + 1
	if _, ok := details["jobId"]; !ok && r.e.job != nil {
		details["jobId"] = r.e.job.ID
	}
	return &httpx.Error{Status: he.Status, Code: he.Code, Title: he.Title, Detail: he.Detail, Details: details}
}

// refused handles an expected refusal per the step's onRefused: fail the message, or carry on.
func (r *stepRun) refused(ref *refusal) error {
	if r.s.choice("onRefused") == "fail" {
		r.e.report(r, "failed", "Refused: "+ref.message)
		return withStep(httpx.Unprocessable(ref.code, ref.message), r)
	}
	r.e.report(r, "refused", "Refused, carrying on: "+ref.message)
	return nil
}

func (e *engine) step(s *cStep) error {
	r := &stepRun{e: e, s: s, where: fmt.Sprintf("step %d (%s)", s.index+1, s.spec.Label), values: map[string]any{}}
	if s.as != "" {
		e.env[s.as] = nil
	}
	if w := s.exprs["when"]; w != nil {
		v, err := w.Eval(e.env)
		if err != nil {
			return mappingFailed(r.where+", when", err)
		}
		if b, ok := v.(bool); v == nil || (ok && !b) {
			e.report(r, "skipped", "Skipped: its condition is false for this message")
			return nil
		}
	}
	if s.spec.NeedsJob && e.job == nil && !e.newJob {
		return withStep(httpx.Unprocessable("no_job", r.where+": no job was matched before this step"), r)
	}
	out, err := r.do()
	if err != nil {
		return err
	}
	if s.as != "" {
		e.env[s.as] = out
	}
	return nil
}

func (r *stepRun) do() (map[string]any, error) {
	switch r.s.spec.Op {
	case "upsertJob":
		return r.upsertJob()
	case "findJob":
		return r.findJob()
	case "updateRef":
		return r.updateRef()
	case "linkRef":
		return r.linkRef()
	case "updateJob":
		return r.updateJob()
	case "transition":
		t, err := r.requiredText("transition")
		if err != nil {
			return nil, err
		}
		return r.transition(t)
	case "cancel":
		return r.cancel()
	case "addHold":
		return r.addHold()
	case "clearHold":
		return r.clearHold()
	case "addNote":
		return r.addNote()
	case "createTask":
		return r.createTask()
	case "completeTasks":
		return r.completeTasks()
	case "stop":
		return nil, r.stop()
	}
	return nil, fmt.Errorf("unknown op %s", r.s.spec.Op)
}

func (r *stepRun) stop() error {
	e := r.e
	if r.s.choice("status") == "processed" {
		result, err := e.evalMap(r.s.maps["result"], r.where+", result")
		if err != nil {
			return err
		}
		r.values = result
		e.report(r, "stopped", "Stops here: processed")
		return &stop{&Outcome{Status: "processed", JobID: e.jobID(), Result: result}}
	}
	reason, err := r.text("reason")
	if err != nil {
		return err
	}
	if reason == "" {
		reason = "ignored by the integration's mapping"
	}
	e.report(r, "stopped", "Stops here: ignored ("+reason+")")
	return &stop{ignoredOutcome(reason, e.jobID())}
}

// reason evaluates a configured reason, or uses the default.
func (r *stepRun) reason(name, fallback string) (string, error) {
	s, err := r.text(name)
	if err != nil || s != "" {
		return s, err
	}
	return fallback, nil
}

// matched applies ifMissing / ifClosed after a step looked a job up.
func (r *stepRun) matched(row *jobs.Row, missing string) (map[string]any, error) {
	e := r.e
	if row == nil {
		switch r.s.choice("ifMissing") {
		case "continue":
			e.setJob(nil)
			e.report(r, "run", "No job matched; carrying on without one")
			return map[string]any{"found": false}, nil
		case "fail":
			msg, err := r.reason("missingReason", missing)
			if err != nil {
				return nil, err
			}
			e.report(r, "failed", msg)
			return nil, withStep(httpx.Unprocessable("job_not_found", msg), r)
		}
		msg, err := r.reason("missingReason", missing)
		if err != nil {
			return nil, err
		}
		e.report(r, "stopped", "Stops here: ignored ("+msg+")")
		return nil, &stop{ignoredOutcome(msg, nil)}
	}
	e.setJob(row)
	if r.s.choice("ifClosed") == "ignore" && workflow.IsTerminal(row.StageCategory) {
		msg, err := r.reason("closedReason", "job is "+row.StageCategory)
		if err != nil {
			return nil, err
		}
		e.report(r, "stopped", "Stops here: ignored ("+msg+")")
		return nil, &stop{ignoredOutcome(msg, e.jobID())}
	}
	return map[string]any{"found": true, "jobId": row.ID, "number": row.Number}, nil
}

func (r *stepRun) fetch(id string) (*jobs.Row, error) {
	if id == "" {
		return nil, nil
	}
	return jobs.FetchJob(r.e.ctx, r.e.c.DB, id, nil)
}

func (r *stepRun) findJob() (map[string]any, error) {
	e := r.e
	var id, missing, what string
	if r.s.choice("by") == "number" {
		n, err := r.requiredText("number")
		if err != nil {
			return nil, err
		}
		if err := e.c.DB.QueryRow(e.ctx, "SELECT id FROM jobs WHERE number = $1 OR id = $1", n).Scan(&id); err != nil && !db.IsNoRows(err) {
			return nil, err
		}
		missing, what = fmt.Sprintf("no job '%s'", n), "job "+n
	} else {
		system, err := r.system()
		if err != nil {
			return nil, err
		}
		ext, err := r.requiredText("externalId")
		if err != nil {
			return nil, err
		}
		if id, err = jobs.FindJobIDByExternalRef(e.ctx, e.c.DB, system, ext); err != nil {
			return nil, err
		}
		missing, what = fmt.Sprintf("no job for %s %s", system, ext), "the job linked to "+system+" "+ext
	}
	row, err := r.fetch(id)
	if err != nil {
		return nil, err
	}
	out, err := r.matched(row, missing)
	if err != nil || row == nil {
		return out, err
	}
	e.report(r, "run", fmt.Sprintf("Found %s: %s (%s)", what, row.Number, row.StageName))
	return out, nil
}

func (r *stepRun) updateRef() (map[string]any, error) {
	e := r.e
	system, err := r.system()
	if err != nil {
		return nil, err
	}
	ext, err := r.requiredText("externalId")
	if err != nil {
		return nil, err
	}
	snap, err := r.eval("snapshot")
	if err != nil {
		return nil, err
	}
	var row *jobs.Row
	if e.dry {
		id, err := jobs.FindJobIDByExternalRef(e.ctx, e.c.DB, system, ext)
		if err != nil {
			return nil, err
		}
		if row, err = r.fetch(id); err != nil {
			return nil, err
		}
	} else if row, err = jobs.RefreshExternalSnapshot(e.ctx, e.c, system, ext, snap); err != nil {
		return nil, withStep(err, r)
	}
	out, err := r.matched(row, "no job linked to "+system+" "+ext)
	if err != nil || row == nil {
		return out, err
	}
	e.report(r, "run", fmt.Sprintf("Refresh the cached copy of %s %s on %s", system, ext, row.Number))
	return out, nil
}

func (r *stepRun) linkRef() (map[string]any, error) {
	e := r.e
	system, err := r.system()
	if err != nil {
		return nil, err
	}
	ext, err := r.requiredText("externalId")
	if err != nil {
		return nil, err
	}
	snap, err := r.eval("snapshot")
	if err != nil {
		return nil, err
	}
	summary := fmt.Sprintf("Link %s %s to %s", system, ext, e.jobLabel())
	if !e.dry {
		row, err := jobs.LinkExternalRef(e.ctx, e.c, e.job.ID, jobs.ExternalRefInput{System: system, ExternalID: ext, Snapshot: rawJSON(snap)})
		if err != nil {
			return nil, withStep(err, r)
		}
		e.setJob(row)
	}
	e.report(r, "run", summary)
	return map[string]any{"linked": true}, nil
}

func (e *engine) jobLabel() string {
	if e.job == nil {
		return "the new job"
	}
	return e.job.Number
}

// jobPatch evaluates a `set` map and customData into create input and an update patch. Null values are left out.
func (r *stepRun) jobPatch() (map[string]any, []string, error) {
	fields := map[string]any{}
	order := []string{}
	set := r.s.maps["set"]
	for _, k := range jobFields {
		x := set[k]
		if x == nil {
			continue
		}
		v, err := x.Eval(r.e.env)
		if err != nil {
			return nil, nil, mappingFailed(r.where+", set."+k, err)
		}
		if v == nil {
			continue
		}
		r.values[k] = v
		fields[k] = v
		order = append(order, k)
	}
	cd, err := r.object("customData")
	if err != nil {
		return nil, nil, err
	}
	for k, v := range cd { // as with fields, null means "not given"
		if v == nil {
			delete(cd, k)
		}
	}
	if len(cd) > 0 {
		fields["customData"] = cd
		order = append(order, "customData")
	}
	return fields, order, nil
}

func strField(fields map[string]any, k string) (*string, error) {
	v, ok := fields[k]
	if !ok {
		return nil, nil
	}
	s, isStr := v.(string)
	if !isStr {
		return nil, fmt.Errorf("set.%s must give text, got %s", k, kindOf(v))
	}
	return &s, nil
}

func (r *stepRun) upsertJob() (map[string]any, error) {
	e := r.e
	system, err := r.system()
	if err != nil {
		return nil, err
	}
	ext, err := r.requiredText("externalId")
	if err != nil {
		return nil, err
	}
	jobType, err := r.requiredText("jobType")
	if err != nil {
		return nil, err
	}
	fields, order, err := r.jobPatch()
	if err != nil {
		return nil, err
	}
	snap, err := r.eval("snapshot")
	if err != nil {
		return nil, err
	}
	in := jobs.CreateInput{JobType: jobType, Snapshot: rawJSON(snap), Address: rawJSON(fields["address"]), Location: rawJSON(fields["location"])}
	if t, ok := fields["title"].(string); ok {
		in.Title = t
	} else {
		return nil, mappingFailed(r.where+", set.title", fmt.Errorf("must give text, got %s", kindOf(fields["title"])))
	}
	for k, dst := range map[string]**string{"description": &in.Description, "priority": &in.Priority, "assignedOrgId": &in.AssignedOrgID, "parentId": &in.ParentID} {
		if *dst, err = strField(fields, k); err != nil {
			return nil, mappingFailed(r.where, err)
		}
	}
	if sc, ok := fields["siteContact"]; ok {
		in.SiteContact = &jobs.SiteContact{}
		if json.Unmarshal(rawJSON(sc), in.SiteContact) != nil {
			return nil, mappingFailed(r.where+", set.siteContact", errors.New("must give an object {name, phone, notes}"))
		}
	}
	if cd, ok := fields["customData"].(map[string]any); ok {
		in.CustomData = cd
	}
	closed := func() (map[string]any, error) {
		if r.s.choice("ifClosed") == "fail" {
			e.report(r, "failed", "The linked job is closed")
			return nil, withStep(httpx.Conflict("job_closed", "job is closed"), r)
		}
		msg, err := r.reason("closedReason", "the job is closed")
		if err != nil {
			return nil, err
		}
		e.report(r, "stopped", "Stops here: ignored ("+msg+")")
		return nil, &stop{ignoredOutcome(msg, nil)}
	}

	if e.dry {
		id, err := jobs.FindJobIDByExternalRef(e.ctx, e.c.DB, system, ext)
		if err != nil {
			return nil, err
		}
		row, err := r.fetch(id)
		if err != nil {
			return nil, err
		}
		if row == nil {
			e.setJob(nil)
			e.newJob = true
			e.env["job"] = map[string]any{"id": nil, "number": nil, "jobType": jobType, "title": in.Title, "stage": nil, "customData": in.CustomData, "openHoldTypes": []any{}}
			e.report(r, "run", fmt.Sprintf("Create a %s job \"%s\" linked to %s %s", e.nameOf("job_types", jobType), in.Title, system, ext))
			return map[string]any{"created": true, "jobId": nil, "number": nil}, nil
		}
		if workflow.IsTerminal(row.StageCategory) && len(order) > 0 {
			e.setJob(row)
			return closed()
		}
		if row.JobType != jobType {
			e.report(r, "failed", fmt.Sprintf("The linked job %s is a %s job, not a %s job", row.Number, e.nameOf("job_types", row.JobType), e.nameOf("job_types", jobType)))
			return nil, withStep(httpx.Conflict("job_type_mismatch", fmt.Sprintf("linked job is a '%s', not '%s'", row.JobType, jobType), map[string]any{"jobId": row.ID}), r)
		}
		e.setJob(row)
		e.report(r, "run", fmt.Sprintf("Update %s (linked to %s %s): %s", row.Number, system, ext, strings.Join(order, ", ")))
		return map[string]any{"created": false, "jobId": row.ID, "number": row.Number}, nil
	}

	var res *jobs.UpsertResult
	err = func() error {
		var err error
		res, err = jobs.UpsertByExternalRef(e.ctx, e.c, system, ext, in, jobs.Patch{Fields: fields, Order: order}, nil)
		return err
	}()
	if err != nil {
		var he *httpx.Error
		if errors.As(err, &he) && he.Code == "job_closed" {
			return closed()
		}
		return nil, withStep(err, r)
	}
	e.setJob(res.Job)
	verb := "Updated"
	if res.Created {
		verb = "Created"
	}
	e.report(r, "run", fmt.Sprintf("%s %s (linked to %s %s)", verb, res.Job.Number, system, ext))
	return map[string]any{"created": res.Created, "jobId": res.Job.ID, "number": res.Job.Number}, nil
}

// jobValue is the job's current value of an API field, for "has it changed" checks.
func (e *engine) jobValue(k string) any {
	if m, ok := e.env["job"].(map[string]any); ok {
		return m[k]
	}
	return nil
}

func sameJSON(a, b any) bool {
	var x, y any
	_ = json.Unmarshal(rawJSON(a), &x)
	_ = json.Unmarshal(rawJSON(b), &y)
	return reflect.DeepEqual(x, y)
}

func (r *stepRun) updateJob() (map[string]any, error) {
	e := r.e
	fields, _, err := r.jobPatch()
	if err != nil {
		return nil, err
	}
	// Only what changes is sent, so a retried message adds no events.
	patch := jobs.Patch{Fields: map[string]any{}}
	for _, k := range jobFields {
		if v, ok := fields[k]; ok && (e.newJob || !sameJSON(v, e.jobValue(k))) {
			patch.Fields[k] = v
			patch.Order = append(patch.Order, k)
		}
	}
	if cd, ok := fields["customData"].(map[string]any); ok {
		current, _ := e.jobValue("customData").(map[string]any)
		var defined map[string]json.RawMessage
		if r.s.choice("unknownCustomFields") == "drop" && !e.newJob {
			jt, err := jobs.GetJobType(e.ctx, e.c.DB, e.job.JobType)
			if err != nil {
				return nil, err
			}
			var schema struct {
				Properties map[string]json.RawMessage `json:"properties"`
			}
			_ = json.Unmarshal(jt.CustomFieldSchema, &schema)
			defined = schema.Properties
			if defined == nil {
				defined = map[string]json.RawMessage{}
			}
		}
		changed := map[string]any{}
		for k, v := range cd {
			if defined != nil {
				if _, ok := defined[k]; !ok {
					continue
				}
			}
			if e.newJob || !sameJSON(v, current[k]) {
				changed[k] = v
			}
		}
		if len(changed) > 0 {
			patch.Fields["customData"] = changed
			patch.Order = append(patch.Order, "customData")
		}
	}
	if len(patch.Order) == 0 {
		e.report(r, "skipped", "Nothing to change: the job already has these values")
		return map[string]any{"ok": true, "updated": false}, nil
	}
	summary := fmt.Sprintf("Update %s: %s", e.jobLabel(), strings.Join(patch.Order, ", "))
	if e.dry {
		e.report(r, "run", summary)
		return map[string]any{"ok": true, "updated": true}, nil
	}
	var row *jobs.Row
	ref, err := attempt(func() error {
		var err error
		row, err = jobs.UpdateJob(e.ctx, e.c, e.job.ID, patch, nil)
		return err
	})
	if err != nil {
		return nil, err
	}
	if ref != nil {
		return map[string]any{"ok": false, "updated": false, "code": ref.code, "error": ref.message}, r.refused(ref)
	}
	e.setJob(row)
	e.report(r, "run", summary)
	return map[string]any{"ok": true, "updated": true}, nil
}

// transition runs (or, in a dry run, checks) a workflow transition out of the job's current stage.
func (r *stepRun) transition(key string) (map[string]any, error) {
	input, err := r.object("input")
	if err != nil {
		return nil, err
	}
	comment, err := r.textPtr("comment")
	if err != nil {
		return nil, err
	}
	return r.runTransition(key, input, comment)
}

func (r *stepRun) runTransition(key string, input map[string]any, comment *string) (map[string]any, error) {
	e := r.e
	out := map[string]any{"transition": key}
	if e.dry {
		if e.newJob {
			e.report(r, "run", fmt.Sprintf("Run '%s' on the new job (guards are checked when it runs)", key))
			out["ok"] = true
			return out, nil
		}
		ts, err := r.evaluateTransitions(input)
		if err != nil {
			return nil, err
		}
		for _, t := range ts {
			if t.Key != key {
				continue
			}
			if t.Allowed {
				out["ok"], out["to"] = true, t.To
				e.report(r, "run", fmt.Sprintf("Run '%s' on %s: %s → %s", transitionName(t.Name, key), e.job.Number, e.stageName(e.job.Stage), e.stageName(t.To)))
				return out, nil
			}
			msgs := make([]string, len(t.Failures))
			for i, f := range t.Failures {
				msgs[i] = f.Message
			}
			ref := &refusal{code: "guard_failed", message: strings.Join(msgs, "; ")}
			out["ok"], out["code"], out["error"] = false, ref.code, ref.message
			return out, r.refused(ref)
		}
		ref := &refusal{code: "invalid_transition", message: fmt.Sprintf("'%s' does not start from the stage %s", key, e.stageName(e.job.Stage))}
		out["ok"], out["code"], out["error"] = false, ref.code, ref.message
		return out, r.refused(ref)
	}
	var row *jobs.Row
	ref, err := attempt(func() error {
		var err error
		row, err = jobs.TransitionJob(e.ctx, e.c, e.job.ID, jobs.TransitionInput{Transition: key, Input: input, Comment: comment}, nil)
		return err
	})
	if err != nil {
		return nil, err
	}
	if ref != nil {
		out["ok"], out["code"], out["error"] = false, ref.code, ref.message
		return out, r.refused(ref)
	}
	from := e.stageName(e.job.Stage)
	e.setJob(row)
	out["ok"], out["to"] = true, row.Stage
	e.report(r, "run", fmt.Sprintf("Ran '%s' on %s: %s → %s", key, row.Number, from, e.stageName(row.Stage)))
	return out, nil
}

// cancel runs the named transition, or the one out of the current stage that leads to a cancelled stage.
func (r *stepRun) cancel() (map[string]any, error) {
	e := r.e
	key, err := r.text("transition")
	if err != nil {
		return nil, err
	}
	reason, err := r.text("reason")
	if err != nil {
		return nil, err
	}
	field, err := r.text("reasonField")
	if err != nil {
		return nil, err
	}
	if key == "" && !e.newJob {
		if key, err = r.cancelTransition(); err != nil {
			return nil, err
		}
		if key == "" {
			return map[string]any{"ok": false, "code": "no_cancel_transition"}, r.refused(&refusal{code: "no_cancel_transition",
				message: fmt.Sprintf("the workflow has no transition from the stage %s to a cancelled stage", e.stageName(e.job.Stage))})
		}
		r.values["transition"] = key
	}
	// The reason goes into the named input field (which the transition may require), or else is the comment.
	var input map[string]any
	var comment *string
	if field != "" && reason != "" {
		input = map[string]any{field: reason}
	} else if reason != "" {
		comment = &reason
	}
	return r.runTransition(key, input, comment)
}

// evaluateTransitions checks the guards of the transitions out of the job's stage, with the input the step would send.
func (r *stepRun) evaluateTransitions(input map[string]any) ([]workflow.TransitionEvaluation, error) {
	e := r.e
	wf, err := workflow.GetByID(e.ctx, e.c.DB, e.job.WorkflowID)
	if err != nil {
		return nil, err
	}
	def, err := wf.Def()
	if err != nil {
		return nil, err
	}
	gc, err := jobs.GuardContext(e.ctx, e.c.DB, e.job, e.c.Principal, e.job.CustomDataMap(), input)
	if err != nil {
		return nil, err
	}
	return workflow.AvailableTransitions(def, gc)
}

func (r *stepRun) cancelTransition() (string, error) {
	e := r.e
	wf, err := workflow.GetByID(e.ctx, e.c.DB, e.job.WorkflowID)
	if err != nil {
		return "", err
	}
	def, err := wf.Def()
	if err != nil {
		return "", err
	}
	cancelled := map[string]bool{}
	for _, s := range def.Stages {
		if s.Category == "cancelled" {
			cancelled[s.Key] = true
		}
	}
	for _, t := range def.Transitions {
		if !cancelled[t.To] {
			continue
		}
		if slices.Contains(t.From, e.job.Stage) || (slices.Contains(t.From, "*") && !workflow.IsTerminal(e.job.StageCategory)) {
			return t.Key, nil
		}
	}
	return "", nil
}

func (r *stepRun) addHold() (map[string]any, error) {
	e := r.e
	typ, err := r.requiredText("holdType")
	if err != nil {
		return nil, err
	}
	in := jobs.AddHoldInput{Type: typ}
	for name, dst := range map[string]**string{"reason": &in.Reason, "ownerDepartment": &in.OwnerDepartment, "expectedClearAt": &in.ExpectedClearAt} {
		if *dst, err = r.textPtr(name); err != nil {
			return nil, err
		}
	}
	if e.job != nil && slices.Contains(e.job.OpenHoldTypes, typ) {
		e.report(r, "skipped", fmt.Sprintf("%s is already on a %s hold", e.job.Number, typ))
		return map[string]any{"ok": true, "added": false}, nil
	}
	summary := fmt.Sprintf("Put %s on a %s hold", e.jobLabel(), typ)
	if e.dry {
		e.report(r, "run", summary)
		return map[string]any{"ok": true, "added": true}, nil
	}
	ref, err := attempt(func() error {
		_, err := jobs.AddHold(e.ctx, e.c, e.job.ID, in)
		return err
	})
	if err != nil {
		return nil, err
	}
	if ref != nil {
		return map[string]any{"ok": false, "added": false, "code": ref.code, "error": ref.message}, r.refused(ref)
	}
	if err := r.refetch(); err != nil {
		return nil, err
	}
	e.report(r, "run", summary)
	return map[string]any{"ok": true, "added": true}, nil
}

func (r *stepRun) refetch() error {
	row, err := r.fetch(r.e.job.ID)
	if err == nil {
		r.e.setJob(row)
	}
	return err
}

func (r *stepRun) clearHold() (map[string]any, error) {
	e := r.e
	v, err := r.eval("holdTypes")
	if err != nil {
		return nil, err
	}
	var types []string
	switch x := v.(type) {
	case string:
		types = []string{x}
	case []any:
		for _, t := range x {
			if s, ok := t.(string); ok {
				types = append(types, s)
			}
		}
	}
	if len(types) == 0 || slices.Contains(types, "") {
		return nil, mappingFailed(r.where+", holdTypes", errors.New("must give a hold type or a list of them"))
	}
	note, err := r.textPtr("note")
	if err != nil {
		return nil, err
	}
	summary := fmt.Sprintf("Clear %s holds on %s", strings.Join(types, ", "), e.jobLabel())
	if e.dry {
		if !e.newJob && !slices.ContainsFunc(e.job.OpenHoldTypes, func(t string) bool { return slices.Contains(types, t) }) {
			return map[string]any{"ok": false, "code": "no_matching_holds"}, r.refused(&refusal{code: "no_matching_holds", message: "no open holds matched"})
		}
		e.report(r, "run", summary)
		return map[string]any{"ok": true}, nil
	}
	var cleared []*jobs.HoldRow
	ref, err := attempt(func() error {
		var err error
		cleared, err = jobs.ClearHolds(e.ctx, e.c, e.job.ID, jobs.ClearHoldsInput{Types: types, Note: note})
		return err
	})
	if err != nil {
		return nil, err
	}
	if ref != nil {
		return map[string]any{"ok": false, "code": ref.code, "error": ref.message}, r.refused(ref)
	}
	if err := r.refetch(); err != nil {
		return nil, err
	}
	e.report(r, "run", summary)
	return map[string]any{"ok": true, "cleared": len(cleared)}, nil
}

func (r *stepRun) addNote() (map[string]any, error) {
	e := r.e
	text, err := r.requiredText("text")
	if err != nil {
		return nil, err
	}
	vis := r.s.choice("visibility")
	summary := fmt.Sprintf("Add a note to %s: %s", e.jobLabel(), text)
	if e.dry {
		e.report(r, "run", summary)
		return map[string]any{"added": true}, nil
	}
	// Keyed by the sender's message id and the step, so a retry or a replay adds the note once.
	cid := fmt.Sprintf("integration:%s:%s:%d", e.key, e.messageID, r.s.index+1)
	if _, _, err := comments.PostComment(e.ctx, e.c, e.job.ID, comments.AddInput{Body: text, Visibility: &vis, ClientCommentID: &cid}); err != nil {
		return nil, withStep(err, r)
	}
	e.report(r, "run", summary)
	return map[string]any{"added": true}, nil
}

func (r *stepRun) openTasks(title string) ([]*jobs.TaskRow, error) {
	if r.e.newJob {
		return nil, nil
	}
	tasks, err := jobs.ListTasks(r.e.ctx, r.e.c.DB, r.e.job.ID)
	if err != nil {
		return nil, err
	}
	var out []*jobs.TaskRow
	for _, t := range tasks {
		if t.Title == title && (t.Status == "open" || t.Status == "in_progress") {
			out = append(out, t)
		}
	}
	return out, nil
}

func (r *stepRun) createTask() (map[string]any, error) {
	e := r.e
	dept, err := r.requiredText("department")
	if err != nil {
		return nil, err
	}
	title, err := r.requiredText("title")
	if err != nil {
		return nil, err
	}
	desc, err := r.textPtr("description")
	if err != nil {
		return nil, err
	}
	skip, set := r.s.bools["skipIfOpen"]
	if !set || skip {
		open, err := r.openTasks(title)
		if err != nil {
			return nil, err
		}
		if len(open) > 0 {
			e.report(r, "skipped", "The task is already open: "+title)
			return map[string]any{"created": false}, nil
		}
	}
	summary := fmt.Sprintf("Create a %s task on %s: %s", e.nameOf("departments", dept), e.jobLabel(), title)
	if !e.dry {
		if _, err := jobs.CreateTask(e.ctx, e.c, e.job.ID, jobs.CreateTaskInput{Department: dept, Title: title, Description: desc}); err != nil {
			return nil, withStep(err, r)
		}
	}
	e.report(r, "run", summary)
	return map[string]any{"created": true}, nil
}

func (r *stepRun) completeTasks() (map[string]any, error) {
	e := r.e
	title, err := r.requiredText("title")
	if err != nil {
		return nil, err
	}
	open, err := r.openTasks(title)
	if err != nil {
		return nil, err
	}
	ids := []any{}
	for _, t := range open {
		if !e.dry {
			if _, err := jobs.UpdateTask(e.ctx, e.c, t.ID, map[string]any{"status": "done"}, nil); err != nil {
				return nil, withStep(err, r)
			}
		}
		ids = append(ids, t.ID)
	}
	if len(ids) == 0 {
		e.report(r, "skipped", "No open task called "+title)
	} else {
		e.report(r, "run", fmt.Sprintf("Complete %d open task(s) called %s", len(ids), title))
	}
	return map[string]any{"completed": len(ids), "taskIds": ids}, nil
}

// transitionName is a transition's name, or its key when it has none.
func transitionName(name, key string) string {
	if name != "" {
		return name
	}
	return key
}
