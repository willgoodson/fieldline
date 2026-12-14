// Package sync is offline sync for the field app (src/sync): pull a crew's jobs with everything needed offline, and
// push the commands a device queued, each applied at most once.
package sync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/willgoodson/fieldline/internal/comments"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/forms"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/scheduling"
)

// Roles that may act on jobs outside their own crew bookings when syncing.
var planners = []string{"admin", "dispatcher", "department_lead", "service"}

// Recently closed jobs stay on devices for a while so crews see the outcome.
const closedRetentionDays = 7

// Hooks are the parts of other modules that sync calls into: attachments and usage (see DefaultHooks). A nil hook
// behaves as that module being absent (empty lists; usage commands are rejected with 501).
type Hooks struct {
	// Attachments is a job's attachments as API views (listAttachments(q, jobId, p, {}) mapped through attachmentView).
	Attachments func(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal) ([]any, error)
	// UsageEntries is a job's usage entries as API views (listJobUsage mapped through usageView).
	UsageEntries func(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal) ([]any, error)
	// UsageCodes is the active usage codes as API views.
	UsageCodes func(ctx context.Context, q db.Querier) ([]any, error)
	// RecordUsage records an entry (payload with clientEntryId defaulting to commandID); returns the entry's job id
	// and whether it was newly created.
	RecordUsage func(ctx context.Context, c jobs.Ctx, jobID string, payload json.RawMessage, commandID string) (string, bool, error)
	// UpdateUsage corrects an entry; baseVersion, when given, must match the entry's version. Returns the job id.
	UpdateUsage func(ctx context.Context, c jobs.Ctx, usageID string, payload json.RawMessage, baseVersion *int) (string, error)
}

type service struct {
	db    *dbPool
	hooks Hooks
	val   validators
}

// Bundle is one job with everything a device needs.
type Bundle struct {
	Job         jobs.JobView                `json:"job"`
	Tasks       []jobs.TaskView             `json:"tasks"`
	OpenHolds   []jobs.HoldView             `json:"openHolds"`
	Assignments []scheduling.AssignmentView `json:"assignments"`
	Forms       []forms.SubmissionView      `json:"forms"`
	Attachments []any                       `json:"attachments"`
	Usage       []any                       `json:"usage"`
	Comments    []comments.View             `json:"comments"`
}

// PullResult is GET /sync.
type PullResult struct {
	Cursor        int64                `json:"cursor"`
	Full          bool                 `json:"full"`
	ServerTime    string               `json:"serverTime"`
	JobIDs        []string             `json:"jobIds"`
	Jobs          []Bundle             `json:"jobs"`
	FormTemplates []forms.TemplateView `json:"formTemplates"`
	UsageCodes    []any                `json:"usageCodes"`
}

// Pull is everything a field device needs for its crew's jobs. With cursor 0 (or a cursor from an older device
// install) it returns a full snapshot; otherwise only jobs touched by events after the cursor. JobIDs is always
// the full current scope: the device drops any local job not in it (reassigned away, removed from crew, closed
// long ago).
func (s *service) pull(ctx context.Context, p *httpx.Principal, cursor int64) (*PullResult, error) {
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var head int64
	if err := tx.QueryRow(ctx, "SELECT COALESCE(max(seq), 0) FROM events").Scan(&head); err != nil {
		return nil, err
	}
	var org *string
	if p.Role == "contractor" {
		org = p.OrgID
	}
	rows, err := tx.Query(ctx,
		`SELECT j.id, j.job_type FROM jobs j
       WHERE j.id IN (SELECT a.job_id FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id
                      WHERE m.client_id = $1 AND a.status <> 'cancelled')
         AND ($2::text IS NULL OR j.assigned_org_id = $2)
         AND (j.closed_at IS NULL OR j.closed_at > now() - make_interval(days => $3))
       ORDER BY j.id`, p.ClientID, org, closedRetentionDays)
	if err != nil {
		return nil, err
	}
	jobIDs := []string{}
	var jobTypes []string
	for rows.Next() {
		var id, jt string
		if err := rows.Scan(&id, &jt); err != nil {
			rows.Close()
			return nil, err
		}
		jobIDs = append(jobIDs, id)
		if !slices.Contains(jobTypes, jt) {
			jobTypes = append(jobTypes, jt)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	full := cursor <= 0 || cursor > head
	changed := jobIDs
	if !full && len(jobIDs) > 0 {
		changed, err = stringRows(ctx, tx, "SELECT DISTINCT job_id FROM events WHERE seq > $1 AND seq <= $2 AND job_id = ANY($3)", cursor, head, jobIDs)
		if err != nil {
			return nil, err
		}
	} else if !full {
		changed = []string{}
	}

	bundles := []Bundle{}
	for _, id := range changed {
		b, err := s.bundle(ctx, tx, id, p)
		if err != nil {
			return nil, err
		}
		bundles = append(bundles, *b)
	}
	latest, err := forms.LatestTemplates(ctx, tx, nil, false)
	if err != nil {
		return nil, err
	}
	templates := []forms.TemplateView{}
	for _, t := range latest {
		if len(t.JobTypes) == 0 || slices.ContainsFunc(t.JobTypes, func(jt string) bool { return slices.Contains(jobTypes, jt) }) {
			templates = append(templates, forms.ViewOfTemplate(t))
		}
	}
	codes := []any{}
	if s.hooks.UsageCodes != nil {
		if codes, err = s.hooks.UsageCodes(ctx, tx); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &PullResult{Cursor: head, Full: full, ServerTime: httpx.ISOTime(time.Now()), JobIDs: jobIDs, Jobs: bundles, FormTemplates: templates, UsageCodes: codes}, nil
}

func (s *service) bundle(ctx context.Context, tx pgx.Tx, id string, p *httpx.Principal) (*Bundle, error) {
	job, err := jobs.FetchJob(ctx, tx, id, p)
	if err != nil {
		return nil, err
	}
	tasks, err := jobs.ListTasks(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	holds, err := jobs.ListHolds(ctx, tx, id, true)
	if err != nil {
		return nil, err
	}
	assignments, err := scheduling.ListJobAssignments(ctx, tx, id, p)
	if err != nil {
		return nil, err
	}
	subs, err := forms.ListSubmissions(ctx, tx, id, p, nil)
	if err != nil {
		return nil, err
	}
	attachments, usage := []any{}, []any{}
	if s.hooks.Attachments != nil {
		if attachments, err = s.hooks.Attachments(ctx, tx, id, p); err != nil {
			return nil, err
		}
	}
	if s.hooks.UsageEntries != nil {
		if usage, err = s.hooks.UsageEntries(ctx, tx, id, p); err != nil {
			return nil, err
		}
	}
	notes, err := comments.ListJobComments(ctx, tx, id, p, comments.ListOpts{})
	if err != nil {
		return nil, err
	}
	b := &Bundle{Job: jobs.View(job), Tasks: make([]jobs.TaskView, len(tasks)), OpenHolds: make([]jobs.HoldView, len(holds)),
		Assignments: make([]scheduling.AssignmentView, len(assignments)), Forms: make([]forms.SubmissionView, len(subs)),
		Attachments: attachments, Usage: usage, Comments: make([]comments.View, len(notes))}
	for i, t := range tasks {
		b.Tasks[i] = jobs.ViewOfTask(t)
	}
	for i, h := range holds {
		b.OpenHolds[i] = jobs.ViewOfHold(h)
	}
	for i, a := range assignments {
		b.Assignments[i] = scheduling.ViewOfAssignment(a)
	}
	for i, f := range subs {
		b.Forms[i] = forms.ViewOfSubmission(f)
	}
	for i, n := range notes {
		b.Comments[i] = comments.ViewOf(n)
	}
	return b, nil
}

func stringRows(ctx context.Context, q db.Querier, sql string, args ...any) ([]string, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

// scopeFor is the scope a command type needs (the endpoint it stands for).
var scopeFor = map[string]string{
	"transition": "jobs:transition", "updateJob": "jobs:write", "updateTask": "jobs:write", "updateAssignment": "jobs:write",
	"submitForm": "jobs:write", "addHold": "jobs:write", "clearHolds": "jobs:write", "recordUsage": "jobs:write",
	"updateUsage": "jobs:write", "addComment": "jobs:write",
}

// Command is one queued device command (the body of POST /sync/commands, per command).
type Command struct {
	ID           string          `json:"id"`
	Type         string          `json:"type"`
	JobID        *string         `json:"jobId"`
	TaskID       *string         `json:"taskId"`
	AssignmentID *string         `json:"assignmentId"`
	UsageID      *string         `json:"usageId"`
	BaseVersion  *int            `json:"baseVersion"`
	Payload      json.RawMessage `json:"payload"`
	ClientTime   *string         `json:"clientTime"`
}

type resultJob struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
	Stage   string `json:"stage"`
}

type resultError struct {
	Status  int             `json:"status"`
	Code    string          `json:"code"`
	Title   string          `json:"title"`
	Details json.RawMessage `json:"details,omitempty"`
}

// CommandResult is the outcome of one command.
type CommandResult struct {
	ID        string       `json:"id"`
	Type      string       `json:"type"`
	Status    string       `json:"status"` // applied | rejected
	Duplicate bool         `json:"duplicate"`
	Warnings  []string     `json:"warnings"`
	Error     *resultError `json:"error,omitempty"`
	Job       *resultJob   `json:"job,omitempty"`
}

func (s *service) execute(ctx context.Context, c jobs.Ctx, cmd *Command, warnings *[]string) (string, error) {
	need := func(field string, v *string) (string, error) {
		if v == nil || *v == "" {
			return "", httpx.BadRequest("invalid_command", cmd.Type+" needs "+field)
		}
		return *v, nil
	}
	switch cmd.Type {
	case "transition":
		id, err := need("jobId", cmd.JobID)
		if err != nil {
			return "", err
		}
		var in jobs.TransitionInput
		if err := json.Unmarshal(cmd.Payload, &in); err != nil {
			return "", err
		}
		j, err := jobs.TransitionJob(ctx, c, id, in, nil)
		if err != nil {
			return "", err
		}
		return j.ID, nil
	case "updateJob":
		id, err := need("jobId", cmd.JobID)
		if err != nil {
			return "", err
		}
		if cmd.BaseVersion != nil {
			current, err := jobs.FetchJob(ctx, c.DB, id, c.Principal)
			if err != nil {
				return "", err
			}
			if current.Version != *cmd.BaseVersion {
				*warnings = append(*warnings, fmt.Sprintf("stale_base_version: job changed from v%d to v%d while offline; your fields were merged over it", *cmd.BaseVersion, current.Version))
			}
		}
		j, err := jobs.UpdateJob(ctx, c, id, orderedPatch(cmd.Payload), nil)
		if err != nil {
			return "", err
		}
		return j.ID, nil
	case "updateTask":
		id, err := need("taskId", cmd.TaskID)
		if err != nil {
			return "", err
		}
		var patch map[string]any
		if err := json.Unmarshal(cmd.Payload, &patch); err != nil {
			return "", err
		}
		t, err := jobs.UpdateTask(ctx, c, id, patch, nil)
		if err != nil {
			return "", err
		}
		return t.JobID, nil
	case "updateAssignment":
		id, err := need("assignmentId", cmd.AssignmentID)
		if err != nil {
			return "", err
		}
		var body struct {
			Status *string `json:"status"`
			Notes  *string `json:"notes"`
		}
		var keys map[string]json.RawMessage
		if err := json.Unmarshal(cmd.Payload, &body); err != nil {
			return "", err
		}
		if err := json.Unmarshal(cmd.Payload, &keys); err != nil {
			return "", err
		}
		_, hasNotes := keys["notes"]
		a, _, err := scheduling.UpdateAssignment(ctx, c, id, scheduling.UpdateAssignmentInput{Status: body.Status, Notes: body.Notes, HasNotes: hasNotes}, nil)
		if err != nil {
			return "", err
		}
		return a.JobID, nil
	case "submitForm":
		id, err := need("jobId", cmd.JobID)
		if err != nil {
			return "", err
		}
		var in forms.SubmitInput
		if err := json.Unmarshal(cmd.Payload, &in); err != nil {
			return "", err
		}
		if in.ClientSubmissionID == nil {
			cid := cmd.ID
			in.ClientSubmissionID = &cid
		}
		sub, created, err := forms.SubmitForm(ctx, c, id, in)
		if err != nil {
			return "", err
		}
		if !created {
			*warnings = append(*warnings, "form_already_submitted")
		}
		return sub.JobID, nil
	case "addHold":
		id, err := need("jobId", cmd.JobID)
		if err != nil {
			return "", err
		}
		var in jobs.AddHoldInput
		if err := json.Unmarshal(cmd.Payload, &in); err != nil {
			return "", err
		}
		h, err := jobs.AddHold(ctx, c, id, in)
		if err != nil {
			return "", err
		}
		return h.JobID, nil
	case "clearHolds":
		id, err := need("jobId", cmd.JobID)
		if err != nil {
			return "", err
		}
		var in jobs.ClearHoldsInput
		if err := json.Unmarshal(cmd.Payload, &in); err != nil {
			return "", err
		}
		cleared, err := jobs.ClearHolds(ctx, c, id, in)
		if err != nil {
			return "", err
		}
		if len(cleared) == 0 {
			return "", nil
		}
		return cleared[0].JobID, nil
	case "recordUsage":
		id, err := need("jobId", cmd.JobID)
		if err != nil {
			return "", err
		}
		if s.hooks.RecordUsage == nil {
			return "", httpx.NotImplemented("sync", "recordUsage (usage module not ported yet)")
		}
		jobID, created, err := s.hooks.RecordUsage(ctx, c, id, cmd.Payload, cmd.ID)
		if err != nil {
			return "", err
		}
		if !created {
			*warnings = append(*warnings, "usage_already_recorded")
		}
		return jobID, nil
	case "updateUsage":
		id, err := need("usageId", cmd.UsageID)
		if err != nil {
			return "", err
		}
		if s.hooks.UpdateUsage == nil {
			return "", httpx.NotImplemented("sync", "updateUsage (usage module not ported yet)")
		}
		// A correction made offline only lands if nobody changed the entry since.
		return s.hooks.UpdateUsage(ctx, c, id, cmd.Payload, cmd.BaseVersion)
	case "addComment":
		id, err := need("jobId", cmd.JobID)
		if err != nil {
			return "", err
		}
		var in comments.AddInput
		if err := json.Unmarshal(cmd.Payload, &in); err != nil {
			return "", err
		}
		// The command id doubles as the note's clientCommentId, so a note sent online and then replayed is stored once.
		if in.ClientCommentID == nil {
			cid := cmd.ID
			in.ClientCommentID = &cid
		}
		row, created, err := comments.PostComment(ctx, c, id, in)
		if err != nil {
			return "", err
		}
		if !created {
			*warnings = append(*warnings, "comment_already_added")
		}
		return row.JobID, nil
	}
	return "", nil
}

func (s *service) targetJobID(ctx context.Context, cmd *Command) (string, error) {
	var sql string
	var arg *string
	switch {
	case cmd.JobID != nil && *cmd.JobID != "":
		return *cmd.JobID, nil
	case cmd.TaskID != nil && *cmd.TaskID != "":
		sql, arg = "SELECT job_id FROM tasks WHERE id = $1", cmd.TaskID
	case cmd.AssignmentID != nil && *cmd.AssignmentID != "":
		sql, arg = "SELECT job_id FROM assignments WHERE id = $1", cmd.AssignmentID
	case cmd.UsageID != nil && *cmd.UsageID != "":
		sql, arg = "SELECT job_id FROM usage_entries WHERE id = $1", cmd.UsageID
	default:
		return "", nil
	}
	var id string
	if err := s.db.QueryRow(ctx, sql, *arg).Scan(&id); err != nil {
		if db.IsNoRows(err) {
			return "", nil
		}
		return "", err
	}
	return id, nil
}

// apply runs a device's queued commands in order. Each command is independent (a rejection does not stop later
// ones) and applied at most once per command id. Conflict policy: the server's rules win. Transitions are checked
// against the job as it is now, and rejections come back with the reason so the device can show it to the tech.
// Field updates merge key by key (last writer wins per field), with a warning when the job changed while offline.
func (s *service) apply(ctx context.Context, p *httpx.Principal, requestID string, commands []Command) ([]json.RawMessage, error) {
	// One replay at a time per client: two tabs or a retry racing the first attempt must not both apply a command.
	// The lock is held by this transaction (on its own connection) while the commands run; commit releases it.
	var results []json.RawMessage
	err := db.WithTx(ctx, s.db, func(lock pgx.Tx) error {
		if err := db.XactLockText(ctx, lock, "sync:"+p.ClientID); err != nil {
			return err
		}
		var err error
		results, err = s.applyLocked(ctx, p, requestID, commands)
		return err
	})
	return results, err
}

func (s *service) applyLocked(ctx context.Context, p *httpx.Principal, requestID string, commands []Command) ([]json.RawMessage, error) {
	c := jobs.Ctx{DB: s.db, Principal: p, RequestID: requestID}
	results := make([]json.RawMessage, 0, len(commands))
	var scope map[string]bool
	if !slices.Contains(planners, p.Role) {
		mine, err := scheduling.MyJobIDs(ctx, s.db, p.ClientID)
		if err != nil {
			return nil, err
		}
		scope = map[string]bool{}
		for _, id := range mine {
			scope[id] = true
		}
	}

	for i := range commands {
		cmd := &commands[i]
		var stored []byte
		err := s.db.QueryRow(ctx, "SELECT result FROM sync_commands WHERE client_id = $1 AND command_id = $2", p.ClientID, cmd.ID).Scan(&stored)
		if err == nil {
			var prev CommandResult
			if err := json.Unmarshal(stored, &prev); err != nil {
				return nil, err
			}
			prev.Duplicate = true
			if prev.Warnings == nil {
				prev.Warnings = []string{}
			}
			b, err := json.Marshal(prev)
			if err != nil {
				return nil, err
			}
			results = append(results, b)
			continue
		}
		if !db.IsNoRows(err) {
			return nil, err
		}

		warnings := []string{}
		res := CommandResult{ID: cmd.ID, Type: cmd.Type, Status: "applied", Warnings: warnings}
		execErr := func() error {
			if problems := s.val.check(cmd.Type, payloadValue(cmd.Payload)); len(problems) > 0 {
				return httpx.BadRequest("invalid_payload", "invalid "+cmd.Type+" payload", map[string]any{"problems": problems})
			}
			if !p.HasScope(scopeFor[cmd.Type]) {
				return httpx.New(403, "forbidden", "missing scope: "+scopeFor[cmd.Type])
			}
			target, err := s.targetJobID(ctx, cmd)
			if err != nil {
				return err
			}
			if target == "" {
				return httpx.New(404, "not_found", "command target not found")
			}
			if scope != nil && !scope[target] {
				return httpx.New(403, "not_assigned", "this job is not booked to your crew")
			}
			jobID, err := s.execute(ctx, c, cmd, &warnings)
			if err != nil {
				return err
			}
			if jobID == "" {
				jobID = target
			}
			job, err := jobs.FetchJob(ctx, s.db, jobID, nil)
			if err != nil {
				return err
			}
			res.Job = &resultJob{ID: job.ID, Version: job.Version, Stage: job.Stage}
			return nil
		}()
		res.Warnings = warnings
		if execErr != nil {
			res.Status, res.Job = "rejected", nil
			var he *httpx.Error
			var pe *pgconn.PgError
			switch {
			case errors.As(execErr, &he):
				res.Error = &resultError{Status: he.Status, Code: he.Code, Title: he.Title}
				if he.Details != nil {
					if res.Error.Details, err = json.Marshal(he.Details); err != nil {
						return nil, err
					}
				}
			case errors.As(execErr, &pe) && (pe.Code == "23503" || pe.Code == "23505" || pe.Code == "22P02"):
				status := 422
				if pe.Code == "23505" {
					status = 409
				}
				res.Error = &resultError{Status: status, Code: "invalid_reference", Title: pe.Message}
			default:
				// Anything else is transient: not stored, so a retry re-runs it.
				res.Error = &resultError{Status: 500, Code: "internal_error", Title: "Temporary server error; retry this command"}
				b, _ := json.Marshal(res)
				results = append(results, b)
				continue
			}
		}
		b, err := json.Marshal(res)
		if err != nil {
			return nil, err
		}
		var jobID *string
		switch {
		case res.Job != nil:
			jobID = &res.Job.ID
		case cmd.JobID != nil:
			jobID = cmd.JobID
		}
		if _, err := s.db.Exec(ctx,
			`INSERT INTO sync_commands (client_id, command_id, type, job_id, result) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (client_id, command_id) DO NOTHING`, p.ClientID, cmd.ID, cmd.Type, jobID, string(b)); err != nil {
			return nil, err
		}
		results = append(results, b)
	}
	return results, nil
}

// payloadValue decodes a payload for validation (nil when it is not an object, which the contract already refuses).
func payloadValue(raw json.RawMessage) any {
	v, _ := decodeOrdered(raw)
	return v
}

// orderedPatch builds an updateJob patch from a payload, keeping the order of its keys.
func orderedPatch(raw json.RawMessage) jobs.Patch {
	fields := map[string]any{}
	_ = json.Unmarshal(raw, &fields)
	var order []string
	seen := map[string]bool{}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err == nil && tok == json.Delim('{') {
		for dec.More() {
			kt, err := dec.Token()
			if err != nil {
				break
			}
			var skip json.RawMessage
			if err := dec.Decode(&skip); err != nil {
				break
			}
			if k, _ := kt.(string); !seen[k] {
				if _, ok := fields[k]; ok {
					seen[k] = true
					order = append(order, k)
				}
			}
		}
	}
	return jobs.Patch{Fields: fields, Order: order}
}
