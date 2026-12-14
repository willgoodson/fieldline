// Package forms is the forms module (src/forms): immutable versions of form templates, and submissions validated
// against the template's JSON Schema.
package forms

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// TemplateRow is a form template version.
type TemplateRow struct {
	ID          string
	Key         string
	Version     int
	Name        string
	Description *string
	JobTypes    []string
	Schema      json.RawMessage
	UI          json.RawMessage
	Active      bool
	CreatedBy   string
	CreatedAt   time.Time
}

// TemplateView is the API shape of a form template.
type TemplateView struct {
	ID          string          `json:"id"`
	Key         string          `json:"key"`
	Version     int             `json:"version"`
	Name        string          `json:"name"`
	Description *string         `json:"description"`
	JobTypes    []string        `json:"jobTypes"`
	Schema      json.RawMessage `json:"schema"`
	UI          json.RawMessage `json:"ui"`
	Active      bool            `json:"active"`
	CreatedAt   string          `json:"createdAt"`
}

// ViewOfTemplate renders a template.
func ViewOfTemplate(t *TemplateRow) TemplateView {
	jt := t.JobTypes
	if jt == nil {
		jt = []string{}
	}
	return TemplateView{ID: t.ID, Key: t.Key, Version: t.Version, Name: t.Name, Description: t.Description, JobTypes: jt,
		Schema: t.Schema, UI: t.UI, Active: t.Active, CreatedAt: httpx.ISOTime(t.CreatedAt)}
}

// SubmissionRow is a form submission.
type SubmissionRow struct {
	ID                 string
	JobID              string
	TemplateID         string
	TemplateKey        string
	TemplateVersion    int
	Data               json.RawMessage
	Stage              string
	Location           json.RawMessage
	CapturedAt         *time.Time
	SubmittedBy        string
	SubmittedAt        time.Time
	ClientSubmissionID *string
}

// SubmissionView is the API shape of a submission.
type SubmissionView struct {
	ID                 string          `json:"id"`
	JobID              string          `json:"jobId"`
	TemplateKey        string          `json:"templateKey"`
	TemplateVersion    int             `json:"templateVersion"`
	Data               json.RawMessage `json:"data"`
	Stage              string          `json:"stage"`
	Location           json.RawMessage `json:"location"`
	CapturedAt         *string         `json:"capturedAt"`
	SubmittedBy        string          `json:"submittedBy"`
	SubmittedAt        string          `json:"submittedAt"`
	ClientSubmissionID *string         `json:"clientSubmissionId"`
}

// ViewOfSubmission renders a submission.
func ViewOfSubmission(s *SubmissionRow) SubmissionView {
	return SubmissionView{ID: s.ID, JobID: s.JobID, TemplateKey: s.TemplateKey, TemplateVersion: s.TemplateVersion, Data: s.Data, Stage: s.Stage,
		Location: s.Location, CapturedAt: httpx.ISOTimePtr(s.CapturedAt), SubmittedBy: s.SubmittedBy, SubmittedAt: httpx.ISOTime(s.SubmittedAt),
		ClientSubmissionID: s.ClientSubmissionID}
}

const templateColumns = "id, key, version, name, description, job_types, schema, ui, active, created_by, created_at"

func scanTemplate(s interface{ Scan(dest ...any) error }) (*TemplateRow, error) {
	var t TemplateRow
	if err := s.Scan(&t.ID, &t.Key, &t.Version, &t.Name, &t.Description, &t.JobTypes, &t.Schema, &t.UI, &t.Active, &t.CreatedBy, &t.CreatedAt); err != nil {
		return nil, err
	}
	return &t, nil
}

const submissionSelect = `SELECT s.id, s.job_id, s.template_id, s.template_key, s.template_version, s.data, s.stage, ST_AsGeoJSON(s.location)::jsonb,
  s.captured_at, s.submitted_by, s.submitted_at, s.client_submission_id FROM form_submissions s`

func scanSubmission(s interface{ Scan(dest ...any) error }) (*SubmissionRow, error) {
	var r SubmissionRow
	if err := s.Scan(&r.ID, &r.JobID, &r.TemplateID, &r.TemplateKey, &r.TemplateVersion, &r.Data, &r.Stage, &r.Location, &r.CapturedAt,
		&r.SubmittedBy, &r.SubmittedAt, &r.ClientSubmissionID); err != nil {
		return nil, err
	}
	if len(r.Location) == 0 {
		r.Location = nil
	}
	return &r, nil
}

func compileFormSchema(raw []byte) (*jsonschema.Schema, error) {
	var probe map[string]any
	if json.Unmarshal(raw, &probe) != nil || probe["type"] != "object" {
		return nil, httpx.Unprocessable("invalid_form_schema", "form schema must have type 'object'")
	}
	sch, err := jobs.CompileSchema(raw)
	if err != nil {
		return nil, httpx.Unprocessable("invalid_form_schema", "form schema is not valid JSON Schema: "+err.Error())
	}
	return sch, nil
}

// Template versions are immutable, so their compiled validators are cached by id.
var (
	validatorsMu sync.Mutex
	validators   = map[string]*jsonschema.Schema{}
)

func validatorFor(t *TemplateRow) (*jsonschema.Schema, error) {
	validatorsMu.Lock()
	v := validators[t.ID]
	validatorsMu.Unlock()
	if v != nil {
		return v, nil
	}
	v, err := compileFormSchema(t.Schema)
	if err != nil {
		return nil, err
	}
	validatorsMu.Lock()
	validators[t.ID] = v
	validatorsMu.Unlock()
	return v, nil
}

// TemplateInput is the body of POST /form-templates.
type TemplateInput struct {
	Key         string          `json:"key"`
	Name        string          `json:"name"`
	Description *string         `json:"description"`
	JobTypes    []string        `json:"jobTypes"`
	Schema      json.RawMessage `json:"schema"`
	UI          json.RawMessage `json:"ui"`
}

// PublishTemplate publishes the next immutable version of a form. Earlier submissions keep pointing at their version.
func PublishTemplate(ctx context.Context, c jobs.Ctx, in TemplateInput) (*TemplateRow, error) {
	if _, err := compileFormSchema(in.Schema); err != nil { // fail fast on a bad schema
		return nil, err
	}
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*TemplateRow, error) {
		if err := db.XactLockText(ctx, tx, "form:"+in.Key); err != nil {
			return nil, err
		}
		if len(in.JobTypes) > 0 {
			rows, err := tx.Query(ctx, "SELECT key FROM job_types WHERE key = ANY($1)", in.JobTypes)
			if err != nil {
				return nil, err
			}
			have := map[string]bool{}
			for rows.Next() {
				var k string
				if err := rows.Scan(&k); err != nil {
					rows.Close()
					return nil, err
				}
				have[k] = true
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return nil, err
			}
			var missing []string
			for _, k := range in.JobTypes {
				if !have[k] {
					missing = append(missing, k)
				}
			}
			if len(missing) > 0 {
				return nil, httpx.Unprocessable("unknown_job_type", "unknown job types: "+strings.Join(missing, ", "))
			}
		}
		var max *int
		if err := tx.QueryRow(ctx, "SELECT max(version) FROM form_templates WHERE key = $1", in.Key).Scan(&max); err != nil {
			return nil, err
		}
		version := 1
		if max != nil {
			version = *max + 1
		}
		jt := in.JobTypes
		if jt == nil {
			jt = []string{}
		}
		ui := string(in.UI)
		if len(in.UI) == 0 {
			ui = "{}"
		}
		t, err := scanTemplate(tx.QueryRow(ctx, `INSERT INTO form_templates (id, key, version, name, description, job_types, schema, ui, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING `+templateColumns,
			ids.New("frm"), in.Key, version, in.Name, in.Description, jt, string(in.Schema), ui, c.Principal.ClientID))
		if err != nil {
			return nil, err
		}
		_, err = events.Emit(ctx, tx, events.New{Type: "form_template.published", Subject: "form:" + t.Key, Actor: c.Principal.Actor(), RequestID: c.RequestID,
			Data: map[string]any{"template": map[string]any{"id": t.ID, "key": t.Key, "version": t.Version, "name": t.Name, "jobTypes": t.JobTypes}}})
		return t, err
	})
}

// LatestTemplates lists the latest version of every form, optionally only those usable on a job type; retired forms
// only with includeRetired.
func LatestTemplates(ctx context.Context, q db.Querier, jobType *string, includeRetired bool) ([]*TemplateRow, error) {
	active := "active AND "
	if includeRetired {
		active = ""
	}
	rows, err := q.Query(ctx, `SELECT DISTINCT ON (key) `+templateColumns+` FROM form_templates
     WHERE `+active+`($1::text IS NULL OR cardinality(job_types) = 0 OR $1 = ANY(job_types))
     ORDER BY key, version DESC`, jobType)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*TemplateRow{}
	for rows.Next() {
		t, err := scanTemplate(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// GetTemplate loads a form version (the latest when version is nil); 404 when missing.
func GetTemplate(ctx context.Context, q db.Querier, key string, version *int) (*TemplateRow, error) {
	t, err := scanTemplate(q.QueryRow(ctx, `SELECT `+templateColumns+` FROM form_templates WHERE key = $1 AND ($2::int IS NULL OR version = $2) ORDER BY version DESC LIMIT 1`,
		key, version))
	if err != nil {
		if db.IsNoRows(err) {
			v := ""
			if version != nil && *version != 0 {
				v = fmt.Sprintf(" v%d", *version)
			}
			return nil, httpx.NotFound(fmt.Sprintf("Form '%s'%s", key, v))
		}
		return nil, err
	}
	return t, nil
}

// SetTemplateActive retires or re-enables every version of a form.
func SetTemplateActive(ctx context.Context, q db.Querier, key string, active bool) error {
	tag, err := q.Exec(ctx, "UPDATE form_templates SET active = $2 WHERE key = $1", key, active)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpx.NotFound(fmt.Sprintf("Form '%s'", key))
	}
	return nil
}

// SubmitInput is the body of POST /jobs/{id}/forms.
type SubmitInput struct {
	TemplateKey     string          `json:"templateKey"`
	TemplateVersion *int            `json:"templateVersion"`
	Data            json.RawMessage `json:"data"`
	CapturedAt      *string         `json:"capturedAt"`
	Location        json.RawMessage `json:"location"`
	// ClientSubmissionID is device-generated; resubmitting the same id returns the original submission.
	ClientSubmissionID *string `json:"clientSubmissionId"`
}

// SubmitForm records a submission for a job.
func SubmitForm(ctx context.Context, c jobs.Ctx, jobID string, in SubmitInput) (*SubmissionRow, bool, error) {
	var loc any
	hasLoc := len(in.Location) > 0 && string(in.Location) != "null"
	if hasLoc {
		if err := json.Unmarshal(in.Location, &loc); err != nil {
			return nil, false, err
		}
		if err := jobs.AssertGeometry(loc); err != nil {
			return nil, false, err
		}
		if t, _ := loc.(map[string]any)["type"].(string); t != "Point" {
			return nil, false, httpx.Unprocessable("invalid_location", "form location must be a Point")
		}
	}
	var captured *time.Time
	if in.CapturedAt != nil {
		t, err := time.Parse(time.RFC3339Nano, *in.CapturedAt)
		if err != nil {
			return nil, false, httpx.BadRequest("invalid_captured_at", "capturedAt must be an ISO date-time")
		}
		captured = &t
	}
	created := true
	sub, err := db.InTx(ctx, c.DB, func(tx pgx.Tx) (*SubmissionRow, error) {
		if in.ClientSubmissionID != nil && *in.ClientSubmissionID != "" {
			prev, err := scanSubmission(tx.QueryRow(ctx, submissionSelect+" WHERE s.submitted_by = $1 AND s.client_submission_id = $2", c.Principal.ClientID, *in.ClientSubmissionID))
			if err == nil {
				if prev.JobID != jobID {
					return nil, httpx.Conflict("client_submission_id_reused", "clientSubmissionId was already used for another job")
				}
				created = false
				return prev, nil
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
		}
		job, err := jobs.FetchJob(ctx, tx, jobID, c.Principal)
		if err != nil {
			return nil, err
		}
		if workflow.IsTerminal(job.StageCategory) {
			return nil, httpx.Conflict("job_closed", "job is "+job.StageCategory)
		}
		tpl, err := GetTemplate(ctx, tx, in.TemplateKey, in.TemplateVersion)
		if err != nil {
			return nil, err
		}
		if !tpl.Active {
			return nil, httpx.Unprocessable("form_inactive", fmt.Sprintf("form '%s' is no longer in use", tpl.Key))
		}
		if len(tpl.JobTypes) > 0 && !contains(tpl.JobTypes, job.JobType) {
			return nil, httpx.Unprocessable("form_not_applicable", fmt.Sprintf("form '%s' does not apply to '%s' jobs", tpl.Key, job.JobType))
		}
		sch, err := validatorFor(tpl)
		if err != nil {
			return nil, err
		}
		var data any
		if err := json.Unmarshal(in.Data, &data); err != nil {
			return nil, err
		}
		problems, err := jobs.SchemaProblems(tpl.Schema, sch, data)
		if err != nil {
			return nil, err
		}
		if problems != nil {
			return nil, httpx.Unprocessable("invalid_form_data", "form data does not match the form schema", map[string]any{"problems": problems})
		}
		id := ids.New("fsb")
		var locText *string
		if hasLoc {
			s := string(in.Location)
			locText = &s
		}
		if _, err := tx.Exec(ctx, `INSERT INTO form_submissions (id, job_id, template_id, template_key, template_version, data, stage, location, captured_at, submitted_by, client_submission_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               CASE WHEN $8::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($8::text), 4326) END, $9, $10, $11)`,
			id, jobID, tpl.ID, tpl.Key, tpl.Version, string(in.Data), job.Stage, locText, captured, c.Principal.ClientID, in.ClientSubmissionID); err != nil {
			return nil, err
		}
		sub, err := scanSubmission(tx.QueryRow(ctx, submissionSelect+" WHERE s.id = $1", id))
		if err != nil {
			return nil, err
		}
		_, err = events.Emit(ctx, tx, events.New{Type: "form.submitted", JobID: jobID, Actor: c.Principal.Actor(), RequestID: c.RequestID,
			Data: map[string]any{"submission": ViewOfSubmission(sub)}})
		return sub, err
	})
	if err != nil {
		return nil, false, err
	}
	return sub, created, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// ListSubmissions lists a job's submissions, oldest first.
func ListSubmissions(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal, templateKey *string) ([]*SubmissionRow, error) {
	if _, err := jobs.FetchJob(ctx, q, jobID, p); err != nil {
		return nil, err
	}
	rows, err := q.Query(ctx, submissionSelect+" WHERE s.job_id = $1 AND ($2::text IS NULL OR s.template_key = $2) ORDER BY s.submitted_at, s.id", jobID, templateKey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*SubmissionRow{}
	for rows.Next() {
		s, err := scanSubmission(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// GetSubmission loads a submission; 404 when missing or its job is outside the caller's scope.
func GetSubmission(ctx context.Context, q db.Querier, id string, p *httpx.Principal) (*SubmissionRow, error) {
	s, err := scanSubmission(q.QueryRow(ctx, submissionSelect+" WHERE s.id = $1", id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Form submission")
		}
		return nil, err
	}
	if _, err := jobs.FetchJob(ctx, q, s.JobID, p); err != nil {
		return nil, err
	}
	return s, nil
}
