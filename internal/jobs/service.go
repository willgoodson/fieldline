package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/mergepatch"
	"github.com/willgoodson/fieldline/internal/sla"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// Ctx is who is calling and from which request: what the service functions need besides a context.
type Ctx struct {
	DB        *pgxpool.Pool
	Principal *httpx.Principal
	RequestID string
}

// ExternalRefInput links a job to an external record.
type ExternalRefInput struct {
	System     string `json:"system"`
	ExternalID string `json:"externalId"`
	// Snapshot is the cached copy of the record; nil when not given (JSON null is the raw bytes "null").
	Snapshot json.RawMessage `json:"snapshot"`
}

// CreateInput is the body of POST /jobs.
type CreateInput struct {
	JobType       string             `json:"jobType"`
	Title         string             `json:"title"`
	Description   *string            `json:"description"`
	Priority      *string            `json:"priority"`
	Location      json.RawMessage    `json:"location"`
	Address       json.RawMessage    `json:"address"`
	ParentID      *string            `json:"parentId"`
	AssignedOrgID *string            `json:"assignedOrgId"`
	CustomData    map[string]any     `json:"customData"`
	ExternalRefs  []ExternalRefInput `json:"externalRefs"`
	SiteContact   *SiteContact       `json:"siteContact"`
	// Snapshot is only used by upsert-by-external-ref.
	Snapshot json.RawMessage `json:"snapshot"`
}

// Patch is a set of fields to change, as the request had them: a key that is present with null clears the field,
// a key that is absent is left alone. Order is the order of the keys in the request.
type Patch struct {
	Fields map[string]any
	Order  []string
}

// TransitionInput is the body of POST /jobs/{id}/transitions.
type TransitionInput struct {
	Transition string         `json:"transition"`
	Input      map[string]any `json:"input"`
	Comment    *string        `json:"comment"`
}

// What people in the field may change on a job: notes and the job's own fields. Everything else is the office's.
var fieldEditable = map[string]bool{"description": true, "customData": true}

func isFieldRole(role string) bool { return role == "technician" || role == "contractor" }

// AssertMayChangeJob: technicians act on jobs booked to their crews; department leads on jobs in their own
// departments. Contractors are already org-scoped.
func AssertMayChangeJob(ctx context.Context, tx db.Querier, p *httpx.Principal, job *Row, what string) error {
	if p.Role == "technician" {
		ok, err := db.Exists(ctx, tx, `SELECT 1 FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id WHERE a.job_id = $1 AND m.client_id = $2 AND a.status <> 'cancelled' LIMIT 1`,
			job.ID, p.ClientID)
		if err != nil {
			return err
		}
		if !ok {
			return httpx.Forbidden("only a crew booked on this job can " + what)
		}
	}
	if p.Role == "department_lead" && len(p.Departments) > 0 && job.Department != nil && *job.Department != "" && !containsStr(p.Departments, *job.Department) {
		name := *job.Department
		_ = tx.QueryRow(ctx, "SELECT name FROM departments WHERE key = $1", *job.Department).Scan(&name)
		return httpx.Forbidden(fmt.Sprintf("This job is with %s, not your department. You can view it but not change it.", name))
	}
	return nil
}

func containsStr(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// normalizeContact trims the contact; one with nothing in it is stored as no contact.
func normalizeContact(c *SiteContact) *SiteContact {
	if c == nil {
		return nil
	}
	v := func(x *string) *string {
		if x == nil {
			return nil
		}
		t := strings.TrimSpace(*x)
		if t == "" {
			return nil
		}
		return &t
	}
	out := &SiteContact{Name: v(c.Name), Phone: v(c.Phone), Notes: v(c.Notes)}
	if out.Name == nil && out.Phone == nil && out.Notes == nil {
		return nil
	}
	return out
}

// onCancelled runs in the transaction that moves a job to a cancelled stage. Packages that hang work off a job
// (scheduling's crew bookings) register here, since they import jobs and not the other way round.
var onCancelled []func(ctx context.Context, c Ctx, tx pgx.Tx, jobID string) error

// OnCancelled registers work to run when a job is cancelled, in the same transaction.
func OnCancelled(f func(ctx context.Context, c Ctx, tx pgx.Tx, jobID string) error) {
	onCancelled = append(onCancelled, f)
}

func (c Ctx) emit(ctx context.Context, tx pgx.Tx, typ, jobID string, data map[string]any) error {
	_, err := events.Emit(ctx, tx, events.New{Type: typ, JobID: jobID, Actor: c.Principal.Actor(), RequestID: c.RequestID, Data: data})
	return err
}

func lockJob(ctx context.Context, tx pgx.Tx, id string, p *httpx.Principal) (*Row, error) {
	ok, err := db.Exists(ctx, tx, "SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", id)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, httpx.NotFound("Job")
	}
	return FetchJob(ctx, tx, id, p)
}

func checkVersion(job *Row, expected *int) error {
	if expected != nil && *expected != job.Version {
		return httpx.PreconditionFailed(fmt.Sprintf("job is at version %d, request expected %d", job.Version, *expected), map[string]any{"currentVersion": job.Version})
	}
	return nil
}

func bumpVersion(ctx context.Context, tx pgx.Tx, jobID string) error {
	_, err := tx.Exec(ctx, "UPDATE jobs SET version = version + 1, updated_at = now() WHERE id = $1", jobID)
	return err
}

func slaDue(def *workflow.Definition, stageKey string) (*time.Time, error) {
	st, err := def.StageOf(stageKey)
	if err != nil {
		return nil, err
	}
	if st.SLAHours == nil || *st.SLAHours == 0 {
		return nil, nil
	}
	t := time.Now().Add(time.Duration(*st.SLAHours * float64(time.Hour)))
	return &t, nil
}

func assertNoParentCycle(ctx context.Context, tx pgx.Tx, jobID, parentID string) error {
	if parentID == jobID {
		return httpx.Unprocessable("invalid_parent", "a job cannot be its own parent")
	}
	cycle, err := db.Exists(ctx, tx, `WITH RECURSIVE ancestors AS (
       SELECT id, parent_id FROM jobs WHERE id = $1
       UNION SELECT j.id, j.parent_id FROM jobs j JOIN ancestors a ON j.id = a.parent_id)
     SELECT 1 FROM ancestors WHERE id = $2`, parentID, jobID)
	if err != nil {
		return err
	}
	if cycle {
		return httpx.Unprocessable("invalid_parent", "parent assignment would create a cycle")
	}
	return nil
}

// jsonEqual compares two values by their JSON form (key order ignored), like isDeepStrictEqual on parsed JSON.
func jsonEqual(a, b any) bool {
	ab, err1 := json.Marshal(a)
	bb, err2 := json.Marshal(b)
	if err1 != nil || err2 != nil {
		return false
	}
	var x, y any
	if json.Unmarshal(ab, &x) != nil || json.Unmarshal(bb, &y) != nil {
		return false
	}
	return reflect.DeepEqual(x, y)
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

func insertExternalRef(ctx context.Context, tx pgx.Tx, jobID string, r ExternalRefInput) error {
	existing, err := FindJobIDByExternalRef(ctx, tx, r.System, r.ExternalID)
	if err != nil {
		return err
	}
	if existing != "" && existing != jobID {
		return httpx.Conflict("external_ref_taken", fmt.Sprintf("%s:%s is already linked to another job", r.System, r.ExternalID), map[string]any{"jobId": existing})
	}
	// The WHERE makes a concurrent claim by another job (committed after our check) surface as a conflict.
	var snapshot any
	if r.Snapshot != nil {
		snapshot = string(r.Snapshot)
	}
	tag, err := tx.Exec(ctx, `INSERT INTO job_external_refs (job_id, system, external_id, snapshot) VALUES ($1, $2, $3, $4)
     ON CONFLICT (system, external_id) DO UPDATE SET snapshot = COALESCE(EXCLUDED.snapshot, job_external_refs.snapshot), synced_at = now()
     WHERE job_external_refs.job_id = EXCLUDED.job_id`, jobID, r.System, r.ExternalID, snapshot)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpx.Conflict("external_ref_taken", fmt.Sprintf("%s:%s is already linked to another job", r.System, r.ExternalID))
	}
	return nil
}

type createOpts struct {
	spawnKey     string
	skipOrgCheck bool
	// preview leaves the job number sequence alone (a dry run is rolled back, and a sequence is not).
	preview bool
}

func rawIsNull(r json.RawMessage) bool { return len(r) == 0 || string(r) == "null" }

func createJobTx(ctx context.Context, c Ctx, tx pgx.Tx, in CreateInput, opts createOpts) (*Row, error) {
	p := c.Principal
	assignedOrgID := in.AssignedOrgID
	if p.Role == "contractor" && !opts.skipOrgCheck {
		if assignedOrgID != nil && (p.OrgID == nil || *assignedOrgID != *p.OrgID) {
			return nil, httpx.Forbidden("contractors can only create jobs for their own org")
		}
		assignedOrgID = p.OrgID
	}
	jt, err := GetJobType(ctx, tx, in.JobType)
	if err != nil {
		return nil, err
	}
	if !jt.Active {
		return nil, httpx.Unprocessable("job_type_inactive", fmt.Sprintf("job type '%s' is not active", jt.Key))
	}
	wf, err := workflow.LatestPublished(ctx, tx, jt.WorkflowKey)
	if err != nil {
		return nil, err
	}
	if wf == nil {
		return nil, httpx.Unprocessable("workflow_not_published", fmt.Sprintf("workflow '%s' has no published version", jt.WorkflowKey))
	}
	customData := in.CustomData
	if customData == nil {
		customData = map[string]any{}
	}
	if err := ValidateCustomData(jt, customData); err != nil {
		return nil, err
	}
	if !rawIsNull(in.Location) {
		var g any
		_ = json.Unmarshal(in.Location, &g)
		if err := AssertGeometry(g); err != nil {
			return nil, err
		}
	}
	if in.ParentID != nil && *in.ParentID != "" {
		var scope *httpx.Principal = p
		if opts.spawnKey != "" {
			scope = nil
		}
		if _, err := FetchJob(ctx, tx, *in.ParentID, scope); err != nil {
			return nil, err
		}
	}

	def, err := wf.Def()
	if err != nil {
		return nil, err
	}
	initial, err := def.StageOf(def.InitialStage)
	if err != nil {
		return nil, err
	}
	id := ids.New("job")
	var number string
	if opts.preview {
		number = "JOB-PREVIEW-" + id
	} else {
		var seq int64
		if err := tx.QueryRow(ctx, "SELECT nextval('job_number_seq')").Scan(&seq); err != nil {
			return nil, err
		}
		number = fmt.Sprintf("JOB-%d-%06d", time.Now().UTC().Year(), seq)
	}
	due, err := slaDue(def, initial.Key)
	if err != nil {
		return nil, err
	}
	priority := jt.DefaultPriority
	if in.Priority != nil {
		priority = *in.Priority
	}
	var location, address, spawnKey any
	if !rawIsNull(in.Location) {
		location = string(in.Location)
	}
	if !rawIsNull(in.Address) {
		address = string(in.Address)
	}
	if opts.spawnKey != "" {
		spawnKey = opts.spawnKey
	}
	var contact any
	if sc := normalizeContact(in.SiteContact); sc != nil {
		b, _ := json.Marshal(sc)
		contact = string(b)
	}
	cd, _ := json.Marshal(customData)
	_, err = tx.Exec(ctx, `INSERT INTO jobs (id, number, job_type, workflow_id, stage, stage_category, department, sla_due_at, title, description,
                       priority, location, address, parent_id, assigned_org_id, custom_data, created_by, spawn_key, site_contact)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
             CASE WHEN $12::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($12::text), 4326) END,
             $13, $14, $15, $16, $17, $18, $19)`,
		id, number, jt.Key, wf.ID, initial.Key, initial.Category, initial.Department, due,
		in.Title, in.Description, priority, location, address, in.ParentID, assignedOrgID, string(cd), p.ClientID, spawnKey, contact)
	if err != nil {
		return nil, err
	}
	for _, r := range in.ExternalRefs {
		if err := insertExternalRef(ctx, tx, id, r); err != nil {
			return nil, err
		}
	}
	if err := sla.OpenStint(ctx, tx, id, nil); err != nil {
		return nil, err
	}
	created, err := FetchJob(ctx, tx, id, nil)
	if err != nil {
		return nil, err
	}
	if err := c.emit(ctx, tx, "job.created", id, map[string]any{"job": View(created)}); err != nil {
		return nil, err
	}
	if err := runActions(ctx, c, tx, id, initial.Key, def.OnCreate); err != nil {
		return nil, err
	}
	if err := sla.SyncPause(ctx, tx, id); err != nil {
		return nil, err
	}
	return FetchJob(ctx, tx, id, nil)
}

// CreateJob creates a job in its job type's latest published workflow.
func CreateJob(ctx context.Context, c Ctx, in CreateInput) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) { return createJobTx(ctx, c, tx, in, createOpts{}) })
}

func updateJobTx(ctx context.Context, c Ctx, tx pgx.Tx, id string, patch Patch, expected *int) (*Row, error) {
	p := c.Principal
	if isFieldRole(p.Role) {
		var blocked []string
		for _, k := range patch.Order {
			if !fieldEditable[k] {
				blocked = append(blocked, k)
			}
		}
		if len(blocked) > 0 {
			return nil, httpx.Forbidden(fmt.Sprintf("%ss may only change the notes and job details, not: %s", p.Role, strings.Join(blocked, ", ")))
		}
	}
	job, err := lockJob(ctx, tx, id, p)
	if err != nil {
		return nil, err
	}
	if err := checkVersion(job, expected); err != nil {
		return nil, err
	}
	if err := AssertMayChangeJob(ctx, tx, p, job, "edit it"); err != nil {
		return nil, err
	}
	if workflow.IsTerminal(job.StageCategory) {
		return nil, httpx.Conflict("job_closed", fmt.Sprintf("job is %s; it can no longer be edited", job.StageCategory))
	}

	var sets []string
	params := []any{id}
	changes := map[string]any{}
	set := func(column, field string, from, to any, sqlValue func(ph string) string, raw any) {
		if jsonEqual(from, to) {
			return
		}
		params = append(params, raw)
		ph := fmt.Sprintf("$%d", len(params))
		if sqlValue != nil {
			ph = sqlValue(ph)
		}
		sets = append(sets, column+" = "+ph)
		changes[field] = map[string]any{"from": from, "to": to}
	}
	f := patch.Fields
	has := func(k string) bool { _, ok := f[k]; return ok }
	if has("title") {
		set("title", "title", job.Title, f["title"], nil, f["title"])
	}
	if has("description") {
		set("description", "description", job.Description, f["description"], nil, f["description"])
	}
	if has("priority") {
		set("priority", "priority", job.Priority, f["priority"], nil, f["priority"])
	}
	if has("address") {
		var raw any
		if f["address"] != nil {
			b, _ := json.Marshal(f["address"])
			raw = string(b)
		}
		set("address", "address", job.Address, f["address"], nil, raw)
	}
	if has("location") {
		var raw any
		if f["location"] != nil {
			if err := AssertGeometry(f["location"]); err != nil {
				return nil, err
			}
			b, _ := json.Marshal(f["location"])
			raw = string(b)
		}
		set("location", "location", job.Location, f["location"],
			func(ph string) string {
				return fmt.Sprintf("CASE WHEN %s::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON(%s::text), 4326) END", ph, ph)
			}, raw)
	}
	if has("parentId") {
		if pid, ok := f["parentId"].(string); ok && pid != "" {
			if _, err := FetchJob(ctx, tx, pid, p); err != nil {
				return nil, err
			}
			if err := assertNoParentCycle(ctx, tx, id, pid); err != nil {
				return nil, err
			}
		}
		set("parent_id", "parentId", job.ParentID, f["parentId"], nil, f["parentId"])
	}
	if has("siteContact") {
		var to *SiteContact
		if f["siteContact"] != nil {
			var sc SiteContact
			b, _ := json.Marshal(f["siteContact"])
			_ = json.Unmarshal(b, &sc)
			to = normalizeContact(&sc)
		}
		var raw any
		if to != nil {
			b, _ := json.Marshal(to)
			raw = string(b)
		}
		set("site_contact", "siteContact", job.Contact(), to, nil, raw)
	}
	if has("assignedOrgId") {
		set("assigned_org_id", "assignedOrgId", job.AssignedOrgID, f["assignedOrgId"], nil, f["assignedOrgId"])
	}
	if has("customData") {
		cdPatch, _ := f["customData"].(map[string]any)
		merged := mergepatch.Apply(job.CustomDataMap(), cdPatch)
		jt, err := GetJobType(ctx, tx, job.JobType)
		if err != nil {
			return nil, err
		}
		if err := ValidateCustomData(jt, merged); err != nil {
			return nil, err
		}
		b, _ := json.Marshal(merged)
		set("custom_data", "customData", job.CustomDataMap(), merged, nil, string(b))
	}
	if len(sets) == 0 {
		return job, nil
	}
	if _, err := tx.Exec(ctx, fmt.Sprintf("UPDATE jobs SET %s, version = version + 1, updated_at = now() WHERE id = $1", strings.Join(sets, ", ")), params...); err != nil {
		return nil, err
	}
	updated, err := FetchJob(ctx, tx, id, nil)
	if err != nil {
		return nil, err
	}
	if err := c.emit(ctx, tx, "job.updated", id, map[string]any{"job": View(updated), "changes": changes}); err != nil {
		return nil, err
	}
	if _, ok := changes["assignedOrgId"]; ok {
		if err := c.emit(ctx, tx, "job.assigned", id, map[string]any{"job": View(updated), "assignedOrgId": updated.AssignedOrgID, "previousOrgId": job.AssignedOrgID}); err != nil {
			return nil, err
		}
	}
	return updated, nil
}

// UpdateJob changes job fields under optimistic concurrency. customData is applied as a JSON Merge Patch.
func UpdateJob(ctx context.Context, c Ctx, id string, patch Patch, expected *int) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) { return updateJobTx(ctx, c, tx, id, patch, expected) })
}

// UpsertResult is the outcome of UpsertByExternalRef.
type UpsertResult struct {
	Created bool
	Job     *Row
}

// UpsertByExternalRef creates or updates the job linked to an external record. Lets source systems (BSS orders,
// NOC alarms...) push state without ever storing Fieldline ids. body is the typed request; fields are the keys it had.
func UpsertByExternalRef(ctx context.Context, c Ctx, system, externalID string, body CreateInput, fields Patch, expected *int) (*UpsertResult, error) {
	return upsertIn(ctx, c, c.DB, system, externalID, body, fields, expected, createOpts{})
}

// upsertIn is UpsertByExternalRef in a transaction begun on b: the pool, or a transaction (a savepoint then).
func upsertIn(ctx context.Context, c Ctx, b db.TxBeginner, system, externalID string, body CreateInput, fields Patch, expected *int, opts createOpts) (*UpsertResult, error) {
	for attempt := 0; attempt < 2; attempt++ {
		res, err := db.InTx(ctx, b, func(tx pgx.Tx) (*UpsertResult, error) {
			existingID, err := FindJobIDByExternalRef(ctx, tx, system, externalID)
			if err != nil {
				return nil, err
			}
			if existingID == "" {
				refs := []ExternalRefInput{}
				for _, r := range body.ExternalRefs {
					if r.System != system || r.ExternalID != externalID {
						refs = append(refs, r)
					}
				}
				refs = append(refs, ExternalRefInput{System: system, ExternalID: externalID, Snapshot: body.Snapshot})
				in := body
				in.ExternalRefs = refs
				job, err := createJobTx(ctx, c, tx, in, opts)
				if err != nil {
					return nil, err
				}
				return &UpsertResult{Created: true, Job: job}, nil
			}
			current, err := FetchJob(ctx, tx, existingID, c.Principal)
			if err != nil {
				return nil, err
			}
			if body.JobType != current.JobType {
				return nil, httpx.Conflict("job_type_mismatch", fmt.Sprintf("linked job is a '%s', not '%s'", current.JobType, body.JobType), map[string]any{"jobId": existingID})
			}
			if body.Snapshot != nil || len(body.ExternalRefs) > 0 {
				all := append(append([]ExternalRefInput{}, body.ExternalRefs...), ExternalRefInput{System: system, ExternalID: externalID, Snapshot: body.Snapshot})
				for _, r := range all {
					if err := insertExternalRef(ctx, tx, existingID, r); err != nil {
						return nil, err
					}
				}
			}
			// Upserts never reset values the caller did not send.
			patchable := Patch{Fields: map[string]any{}}
			for _, k := range fields.Order {
				switch k {
				case "jobType", "externalRefs", "snapshot":
					continue
				}
				patchable.Fields[k] = fields.Fields[k]
				patchable.Order = append(patchable.Order, k)
			}
			updated := current
			if !(workflow.IsTerminal(current.StageCategory) && len(patchable.Order) == 0) {
				if updated, err = updateJobTx(ctx, c, tx, existingID, patchable, expected); err != nil {
					return nil, err
				}
			}
			return &UpsertResult{Created: false, Job: updated}, nil
		})
		if err != nil {
			// Two creators raced on the same external ref: the loser's transaction (and its half-created job)
			// rolls back, and it retries as an update of the winner's job.
			var he *httpx.Error
			if attempt == 0 && errors.As(err, &he) && he.Code == "external_ref_taken" {
				continue
			}
			return nil, err
		}
		return res, nil
	}
	return nil, errors.New("unreachable")
}

// LinkExternalRef links an external record to a job.
func LinkExternalRef(ctx context.Context, c Ctx, jobID string, ref ExternalRefInput) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		if _, err := lockJob(ctx, tx, jobID, c.Principal); err != nil {
			return nil, err
		}
		if err := insertExternalRef(ctx, tx, jobID, ref); err != nil {
			return nil, err
		}
		if err := bumpVersion(ctx, tx, jobID); err != nil {
			return nil, err
		}
		job, err := FetchJob(ctx, tx, jobID, nil)
		if err != nil {
			return nil, err
		}
		return job, c.emit(ctx, tx, "job.external_ref_linked", jobID, map[string]any{"job": View(job), "externalRef": map[string]any{"system": ref.System, "externalId": ref.ExternalID}})
	})
}

// UnlinkExternalRef removes a link to an external record from a job (a link made by mistake, or to a record that no
// longer applies). Linking it again later is fine.
func UnlinkExternalRef(ctx context.Context, c Ctx, jobID, system, externalID string) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		job, err := lockJob(ctx, tx, jobID, c.Principal)
		if err != nil {
			return nil, err
		}
		if err := AssertMayChangeJob(ctx, tx, c.Principal, job, "unlink it from another system"); err != nil {
			return nil, err
		}
		tag, err := tx.Exec(ctx, "DELETE FROM job_external_refs WHERE job_id = $1 AND system = $2 AND external_id = $3", jobID, system, externalID)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() == 0 {
			return nil, httpx.NotFound(fmt.Sprintf("External record %s:%s on this job", system, externalID))
		}
		if err := bumpVersion(ctx, tx, jobID); err != nil {
			return nil, err
		}
		job, err = FetchJob(ctx, tx, jobID, nil)
		if err != nil {
			return nil, err
		}
		return job, c.emit(ctx, tx, "job.external_ref_unlinked", jobID, map[string]any{"job": View(job), "externalRef": map[string]any{"system": system, "externalId": externalID}})
	})
}

// RefreshExternalSnapshot refreshes the cached copy of an external record (a GIS feature, say) on the job it is
// linked to. Returns nil when no job links to it.
func RefreshExternalSnapshot(ctx context.Context, c Ctx, system, externalID string, snapshot any) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		jobID, err := FindJobIDByExternalRef(ctx, tx, system, externalID)
		if err != nil || jobID == "" {
			return nil, err
		}
		if _, err := lockJob(ctx, tx, jobID, c.Principal); err != nil {
			return nil, err
		}
		b, _ := json.Marshal(snapshot)
		if _, err := tx.Exec(ctx, "UPDATE job_external_refs SET snapshot = $3, synced_at = now() WHERE system = $1 AND external_id = $2", system, externalID, string(b)); err != nil {
			return nil, err
		}
		if err := bumpVersion(ctx, tx, jobID); err != nil {
			return nil, err
		}
		job, err := FetchJob(ctx, tx, jobID, nil)
		if err != nil {
			return nil, err
		}
		return job, c.emit(ctx, tx, "job.external_ref_updated", jobID, map[string]any{"job": View(job), "externalRef": map[string]any{"system": system, "externalId": externalID, "snapshot": snapshot}})
	})
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

// GuardContext gathers every fact the workflow guards can look at, in one place.
func GuardContext(ctx context.Context, q db.Querier, job *Row, p *httpx.Principal, customData, input map[string]any) (*workflow.GuardContext, error) {
	gc := &workflow.GuardContext{
		Job: workflow.JobFacts{Stage: job.Stage, StageEnteredAt: job.StageEnteredAt, CustomData: customData,
			HasLocation: job.Location != nil, AssignedOrgID: job.AssignedOrgID, Department: job.Department},
		Input: input, Principal: p, OpenHolds: []string{},
	}
	if gc.Input == nil {
		gc.Input = map[string]any{}
	}
	labels, err := guardLabels(ctx, q, job.JobType)
	if err != nil {
		return nil, err
	}
	gc.Labels = labels
	holds, err := ListHolds(ctx, q, job.ID, true)
	if err != nil {
		return nil, err
	}
	for _, h := range holds {
		gc.OpenHolds = append(gc.OpenHolds, h.Type)
	}
	tasks, err := ListTasks(ctx, q, job.ID)
	if err != nil {
		return nil, err
	}
	for _, t := range tasks {
		gc.Tasks = append(gc.Tasks, workflow.TaskFact{Status: t.Status, Department: t.Department, Stage: t.Stage})
	}
	scanAll := func(sql string, args []any, each func(rows pgx.Rows) error) error {
		rows, err := q.Query(ctx, sql, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if err := each(rows); err != nil {
				return err
			}
		}
		return rows.Err()
	}
	if err := scanAll("SELECT template_key, submitted_at FROM form_submissions WHERE job_id = $1", []any{job.ID}, func(r pgx.Rows) error {
		var f workflow.FormFact
		if err := r.Scan(&f.TemplateKey, &f.SubmittedAt); err != nil {
			return err
		}
		gc.Forms = append(gc.Forms, f)
		return nil
	}); err != nil {
		return nil, err
	}
	if err := scanAll(`SELECT kind, tags, stored_at FROM attachments WHERE job_id = $1 AND status = 'stored'`, []any{job.ID}, func(r pgx.Rows) error {
		var a workflow.AttachmentFact
		var stored *time.Time
		if err := r.Scan(&a.Kind, &a.Tags, &stored); err != nil {
			return err
		}
		if stored != nil {
			a.StoredAt = *stored
		}
		gc.Attachments = append(gc.Attachments, a)
		return nil
	}); err != nil {
		return nil, err
	}
	if err := q.QueryRow(ctx, `SELECT count(*)::int FROM assignments WHERE job_id = $1 AND status <> 'cancelled'`, job.ID).Scan(&gc.ActiveAssignments); err != nil {
		return nil, err
	}
	if err := scanAll(`SELECT j.number, j.stage_category AS category FROM job_dependencies d JOIN jobs j ON j.id = d.depends_on_id WHERE d.job_id = $1 ORDER BY j.number`, []any{job.ID}, func(r pgx.Rows) error {
		var d workflow.DependencyFact
		if err := r.Scan(&d.Number, &d.Category); err != nil {
			return err
		}
		gc.Dependencies = append(gc.Dependencies, d)
		return nil
	}); err != nil {
		return nil, err
	}
	if err := scanAll("SELECT number, job_type, stage_category AS category FROM jobs WHERE parent_id = $1 ORDER BY number", []any{job.ID}, func(r pgx.Rows) error {
		var ch workflow.ChildFact
		if err := r.Scan(&ch.Number, &ch.JobType, &ch.Category); err != nil {
			return err
		}
		gc.Children = append(gc.Children, ch)
		return nil
	}); err != nil {
		return nil, err
	}
	if err := scanAll(`SELECT kind, code, status FROM usage_entries WHERE job_id = $1 AND status <> 'deleted'`, []any{job.ID}, func(r pgx.Rows) error {
		var u workflow.UsageFact
		if err := r.Scan(&u.Kind, &u.Code, &u.Status); err != nil {
			return err
		}
		gc.Usage = append(gc.Usage, u)
		return nil
	}); err != nil {
		return nil, err
	}
	return gc, nil
}

// guardLabels gathers the names the guard reasons use: department names and the job type's field titles.
func guardLabels(ctx context.Context, q db.Querier, jobType string) (*workflow.Labels, error) {
	l := &workflow.Labels{Departments: map[string]string{}}
	rows, err := q.Query(ctx, "SELECT key, name FROM departments")
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var k, n string
		if err := rows.Scan(&k, &n); err != nil {
			rows.Close()
			return nil, err
		}
		l.Departments[k] = n
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var schema []byte
	err = q.QueryRow(ctx, "SELECT custom_field_schema FROM job_types WHERE key = $1", jobType).Scan(&schema)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	workflow.FieldLabelsFromSchema(schema, l)
	return l, nil
}

// Transitions is the body of GET /jobs/{id}/transitions.
type Transitions struct {
	JobVersion  int                             `json:"jobVersion"`
	Stage       string                          `json:"stage"`
	Transitions []workflow.TransitionEvaluation `json:"transitions"`
}

// DescribeTransitions lists the transitions out of the current stage, each with the reasons it is blocked (if any).
func DescribeTransitions(ctx context.Context, c Ctx, jobID string) (*Transitions, error) {
	job, err := FetchJob(ctx, c.DB, jobID, c.Principal)
	if err != nil {
		return nil, err
	}
	wf, err := workflow.GetByID(ctx, c.DB, job.WorkflowID)
	if err != nil {
		return nil, err
	}
	def, err := wf.Def()
	if err != nil {
		return nil, err
	}
	gc, err := GuardContext(ctx, c.DB, job, c.Principal, job.CustomDataMap(), nil)
	if err != nil {
		return nil, err
	}
	ts, err := workflow.AvailableTransitions(def, gc)
	if err != nil {
		return nil, err
	}
	return &Transitions{JobVersion: job.Version, Stage: job.Stage, Transitions: ts}, nil
}

// RunBookingTransition runs the first transition out of the job's stage that is marked onBooking and whose guards
// pass. It reports the transition's name, or "" when none applied. Called after a crew is booked.
func RunBookingTransition(ctx context.Context, c Ctx, jobID string) (string, error) {
	job, err := FetchJob(ctx, c.DB, jobID, c.Principal)
	if err != nil {
		return "", err
	}
	wf, err := workflow.GetByID(ctx, c.DB, job.WorkflowID)
	if err != nil {
		return "", err
	}
	def, err := wf.Def()
	if err != nil {
		return "", err
	}
	gc, err := GuardContext(ctx, c.DB, job, c.Principal, job.CustomDataMap(), nil)
	if err != nil {
		return "", err
	}
	evals, err := workflow.AvailableTransitions(def, gc)
	if err != nil {
		return "", err
	}
	for _, e := range evals {
		t, err := workflow.FindTransition(def, job.Stage, e.Key)
		if err != nil || !t.OnBooking || !e.Allowed {
			continue
		}
		v := job.Version
		if _, err := TransitionJob(ctx, c, jobID, TransitionInput{Transition: e.Key}, &v); err != nil {
			return "", err
		}
		return e.Name, nil
	}
	return "", nil
}

// TransitionJob moves a job through its workflow: guards are evaluated server-side, input is merged into custom
// data first, then the stage changes and the transition's actions run.
func TransitionJob(ctx context.Context, c Ctx, jobID string, req TransitionInput, expected *int) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		job, err := lockJob(ctx, tx, jobID, c.Principal)
		if err != nil {
			return nil, err
		}
		if err := checkVersion(job, expected); err != nil {
			return nil, err
		}
		wf, err := workflow.GetByID(ctx, tx, job.WorkflowID)
		if err != nil {
			return nil, err
		}
		def, err := wf.Def()
		if err != nil {
			return nil, err
		}
		t, err := workflow.FindTransition(def, job.Stage, req.Transition)
		if err != nil {
			return nil, err
		}
		if t == nil {
			known := false
			for _, x := range def.Transitions {
				if x.Key == req.Transition {
					known = true
				}
			}
			if known {
				return nil, httpx.Conflict("transition_not_available", fmt.Sprintf("'%s' is not available from stage '%s'", req.Transition, job.Stage), map[string]any{"stage": job.Stage})
			}
			return nil, httpx.Conflict("unknown_transition", fmt.Sprintf("workflow has no transition '%s'", req.Transition), map[string]any{"stage": job.Stage})
		}
		input := req.Input
		if input == nil {
			input = map[string]any{}
		}
		customData := job.CustomDataMap()
		merged := false
		if len(input) > 0 {
			customData = mergepatch.Apply(customData, input)
			merged = true
		}
		if merged {
			jt, err := GetJobType(ctx, tx, job.JobType)
			if err != nil {
				return nil, err
			}
			if err := ValidateCustomData(jt, customData); err != nil {
				return nil, err
			}
		}
		gc, err := GuardContext(ctx, tx, job, c.Principal, customData, input)
		if err != nil {
			return nil, err
		}
		result := workflow.EvaluateTransition(*t, gc)
		if !result.Allowed {
			// Not being allowed to act at all wins over business-rule failures.
			forbidden := false
			for _, f := range result.Failures {
				switch f.Guard {
				case "scope", "role", "org", "department":
					forbidden = true
				}
			}
			status, code := 409, "guard_failed"
			if forbidden {
				status, code = 403, "transition_forbidden"
			}
			return nil, httpx.New(status, code, fmt.Sprintf("transition '%s' is blocked", t.Key), map[string]any{"failures": result.Failures})
		}

		to, err := def.StageOf(t.To)
		if err != nil {
			return nil, err
		}
		terminal := workflow.IsTerminal(to.Category)
		if err := sla.CloseStint(ctx, tx, jobID, &t.Key); err != nil {
			return nil, err
		}
		due, err := slaDue(def, to.Key)
		if err != nil {
			return nil, err
		}
		var closedAt *time.Time
		if terminal {
			now := time.Now()
			closedAt = &now
		}
		cd, _ := json.Marshal(customData)
		if _, err := tx.Exec(ctx, `UPDATE jobs SET stage = $2, stage_category = $3, department = $4, stage_entered_at = now(), sla_due_at = $5,
              sla_paused_at = NULL, custom_data = $6, closed_at = $7, version = version + 1, updated_at = now()
       WHERE id = $1`, jobID, to.Key, to.Category, to.Department, due, string(cd), closedAt); err != nil {
			return nil, err
		}
		if err := sla.OpenStint(ctx, tx, jobID, &t.Key); err != nil {
			return nil, err
		}
		moved, err := FetchJob(ctx, tx, jobID, nil)
		if err != nil {
			return nil, err
		}
		if err := c.emit(ctx, tx, "job.stage_changed", jobID, map[string]any{
			"job": View(moved), "transition": t.Key, "from": job.Stage, "to": to.Key, "comment": req.Comment, "input": input,
		}); err != nil {
			return nil, err
		}
		if err := runActions(ctx, c, tx, jobID, to.Key, t.Actions); err != nil {
			return nil, err
		}
		if err := sla.SyncPause(ctx, tx, jobID); err != nil {
			return nil, err
		}
		final, err := FetchJob(ctx, tx, jobID, nil)
		if err != nil {
			return nil, err
		}
		if to.Category == workflow.CategoryDone {
			if err := c.emit(ctx, tx, "job.completed", jobID, map[string]any{"job": View(final)}); err != nil {
				return nil, err
			}
			if err := announceUnblocked(ctx, c, tx, jobID); err != nil {
				return nil, err
			}
		}
		if to.Category == workflow.CategoryCancelled {
			for _, hook := range onCancelled {
				if err := hook(ctx, c, tx, jobID); err != nil {
					return nil, err
				}
			}
			if err := c.emit(ctx, tx, "job.cancelled", jobID, map[string]any{"job": View(final), "comment": req.Comment}); err != nil {
				return nil, err
			}
		}
		return final, nil
	})
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

// CreateTaskInput is the body of POST /jobs/{id}/tasks.
type CreateTaskInput struct {
	Department  string  `json:"department"`
	Title       string  `json:"title"`
	Description *string `json:"description"`
	Assignee    *string `json:"assignee"`
	DueAt       *string `json:"dueAt"`
}

// assertTaskAccess: field roles and department leads work only their own departments' tasks (when they have
// departments). A technician also needs a crew of theirs booked on the job, the same rule as for editing the job,
// unless the task is their department's work and no crew of that department is booked on the job: work handed out
// by department rather than by booking (an 811 locate, say) stays with that department's people.
func assertTaskAccess(ctx context.Context, tx pgx.Tx, p *httpx.Principal, job *Row, department, what string) error {
	switch p.Role {
	case "technician", "contractor", "department_lead":
		if len(p.Departments) > 0 && !containsStr(p.Departments, department) {
			name := department
			_ = tx.QueryRow(ctx, "SELECT name FROM departments WHERE key = $1", department).Scan(&name)
			return httpx.Forbidden(fmt.Sprintf("This task belongs to %s, not your department.", name))
		}
	}
	if p.Role != "technician" {
		return nil
	}
	if containsStr(p.Departments, department) {
		booked, err := db.Exists(ctx, tx, `SELECT 1 FROM assignments a JOIN crews c ON c.id = a.crew_id
        WHERE a.job_id = $1 AND a.status <> 'cancelled' AND c.department = $2 LIMIT 1`, job.ID, department)
		if err != nil {
			return err
		}
		if !booked {
			return nil
		}
	}
	return AssertMayChangeJob(ctx, tx, p, job, what)
}

// CreateTask adds a task for a department to a job.
func CreateTask(ctx context.Context, c Ctx, jobID string, in CreateTaskInput) (*TaskRow, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*TaskRow, error) {
		job, err := lockJob(ctx, tx, jobID, c.Principal)
		if err != nil {
			return nil, err
		}
		if workflow.IsTerminal(job.StageCategory) {
			return nil, httpx.Conflict("job_closed", "job is "+job.StageCategory)
		}
		if err := assertTaskAccess(ctx, tx, c.Principal, job, in.Department, "add tasks to it"); err != nil {
			return nil, err
		}
		task, err := scanTask(tx.QueryRow(ctx, `INSERT INTO tasks (id, job_id, department, title, description, status, assignee, due_at, stage, created_by)
       VALUES ($1, $2, $3, $4, $5, 'open', $6, $7::timestamptz, $8, $9) RETURNING `+taskColumns,
			ids.New("tsk"), jobID, in.Department, in.Title, in.Description, in.Assignee, in.DueAt, job.Stage, c.Principal.ClientID))
		if err != nil {
			return nil, err
		}
		return task, c.emit(ctx, tx, "task.created", jobID, map[string]any{"task": ViewOfTask(task)})
	})
}

// GetTask loads a task, checking the caller may see its job.
func GetTask(ctx context.Context, c Ctx, taskID string) (*TaskRow, error) {
	t, err := getTask(ctx, c.DB, taskID, false)
	if err != nil {
		return nil, err
	}
	if _, err := FetchJob(ctx, c.DB, t.JobID, c.Principal); err != nil { // scoping
		return nil, err
	}
	return t, nil
}

func getTask(ctx context.Context, q db.Querier, id string, forUpdate bool) (*TaskRow, error) {
	t, err := GetTaskRow(ctx, q, id, forUpdate)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, httpx.NotFound("Task")
	}
	return t, nil
}

func isoOrNil(t *time.Time) any {
	if t == nil {
		return nil
	}
	return httpx.ISOTime(*t)
}

// UpdateTask changes a task under optimistic concurrency. patch holds the keys the request had.
func UpdateTask(ctx context.Context, c Ctx, taskID string, patch map[string]any, expected *int) (*TaskRow, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*TaskRow, error) {
		task, err := getTask(ctx, tx, taskID, true)
		if err != nil {
			return nil, err
		}
		job, err := FetchJob(ctx, tx, task.JobID, c.Principal)
		if err != nil {
			return nil, err
		}
		if err := assertTaskAccess(ctx, tx, c.Principal, job, task.Department, "change its tasks"); err != nil {
			return nil, err
		}
		if expected != nil && *expected != task.Version {
			return nil, httpx.PreconditionFailed(fmt.Sprintf("task is at version %d, request expected %d", task.Version, *expected), map[string]any{"currentVersion": task.Version})
		}
		changes := map[string]any{}
		next := *task
		str := func(v any) *string {
			if s, ok := v.(string); ok {
				return &s
			}
			return nil
		}
		strVal := func(p *string) any {
			if p == nil {
				return nil
			}
			return *p
		}
		if v, ok := patch["status"]; ok {
			if s, _ := v.(string); s != task.Status {
				next.Status = s
				changes["status"] = map[string]any{"from": task.Status, "to": s}
			}
		}
		if v, ok := patch["title"]; ok {
			if s, _ := v.(string); s != task.Title {
				next.Title = s
				changes["title"] = map[string]any{"from": task.Title, "to": s}
			}
		}
		if v, ok := patch["description"]; ok {
			to := str(v)
			if strVal(to) != strVal(task.Description) {
				next.Description = to
				changes["description"] = map[string]any{"from": strVal(task.Description), "to": strVal(to)}
			}
		}
		if v, ok := patch["assignee"]; ok {
			to := str(v)
			if strVal(to) != strVal(task.Assignee) {
				next.Assignee = to
				changes["assignee"] = map[string]any{"from": strVal(task.Assignee), "to": strVal(to)}
			}
		}
		if v, ok := patch["dueAt"]; ok {
			var to *time.Time
			if s, isStr := v.(string); isStr {
				t, err := time.Parse(time.RFC3339Nano, s)
				if err != nil {
					return nil, httpx.BadRequest("invalid_value", "A date/time value is invalid")
				}
				to = &t
			}
			if isoOrNil(to) != isoOrNil(task.DueAt) {
				next.DueAt = to
				changes["dueAt"] = map[string]any{"from": isoOrNil(task.DueAt), "to": isoOrNil(to)}
			}
		}
		if len(changes) == 0 {
			return task, nil
		}
		var completedAt *time.Time
		if next.Status == "done" {
			if task.CompletedAt != nil {
				completedAt = task.CompletedAt
			} else {
				now := time.Now()
				completedAt = &now
			}
		}
		updated, err := scanTask(tx.QueryRow(ctx, `UPDATE tasks SET status = $2, title = $3, description = $4, assignee = $5, due_at = $6, completed_at = $7,
              version = version + 1, updated_at = now() WHERE id = $1 RETURNING `+taskColumns,
			taskID, next.Status, next.Title, next.Description, next.Assignee, next.DueAt, completedAt))
		if err != nil {
			return nil, err
		}
		view := ViewOfTask(updated)
		if err := c.emit(ctx, tx, "task.updated", task.JobID, map[string]any{"task": view, "changes": changes}); err != nil {
			return nil, err
		}
		if _, ok := changes["status"]; ok && next.Status == "done" {
			if err := c.emit(ctx, tx, "task.completed", task.JobID, map[string]any{"task": view}); err != nil {
				return nil, err
			}
		}
		return updated, nil
	})
}

// ---------------------------------------------------------------------------
// Holds
// ---------------------------------------------------------------------------

// AddHoldInput is the body of POST /jobs/{id}/holds.
type AddHoldInput struct {
	Type            string  `json:"type"`
	Reason          *string `json:"reason"`
	OwnerDepartment *string `json:"ownerDepartment"`
	ExpectedClearAt *string `json:"expectedClearAt"`
}

// AddHold puts a job on hold (a typed blocker) and pauses its SLA clock.
func AddHold(ctx context.Context, c Ctx, jobID string, in AddHoldInput) (*HoldRow, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*HoldRow, error) {
		job, err := lockJob(ctx, tx, jobID, c.Principal)
		if err != nil {
			return nil, err
		}
		if workflow.IsTerminal(job.StageCategory) {
			return nil, httpx.Conflict("job_closed", "job is "+job.StageCategory)
		}
		if err := AssertMayChangeJob(ctx, tx, c.Principal, job, "put it on hold"); err != nil {
			return nil, err
		}
		hold, err := scanHold(tx.QueryRow(ctx, `INSERT INTO holds (id, job_id, type, reason, owner_department, expected_clear_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7) RETURNING `+holdColumns,
			ids.New("hld"), jobID, in.Type, in.Reason, in.OwnerDepartment, in.ExpectedClearAt, c.Principal.ClientID))
		if err != nil {
			return nil, err
		}
		if err := bumpVersion(ctx, tx, jobID); err != nil {
			return nil, err
		}
		if err := sla.SyncPause(ctx, tx, jobID); err != nil {
			return nil, err
		}
		return hold, c.emit(ctx, tx, "hold.added", jobID, map[string]any{"hold": ViewOfHold(hold)})
	})
}

// ClearHoldsInput is the body of POST /jobs/{id}/holds/clear.
type ClearHoldsInput struct {
	HoldIDs []string `json:"holdIds"`
	Types   []string `json:"types"`
	Note    *string  `json:"note"`
}

// ClearHolds clears open holds by id and/or type and resumes the SLA clock when the last one goes.
func ClearHolds(ctx context.Context, c Ctx, jobID string, sel ClearHoldsInput) ([]*HoldRow, error) {
	if len(sel.HoldIDs) == 0 && len(sel.Types) == 0 {
		return nil, httpx.BadRequest("selector_required", "give holdIds and/or types")
	}
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) ([]*HoldRow, error) {
		p := c.Principal
		job, err := lockJob(ctx, tx, jobID, p)
		if err != nil {
			return nil, err
		}
		if err := AssertMayChangeJob(ctx, tx, p, job, "clear its holds"); err != nil {
			return nil, err
		}
		var holdIDs, types any
		if len(sel.HoldIDs) > 0 {
			holdIDs = sel.HoldIDs
		}
		if len(sel.Types) > 0 {
			types = sel.Types
		}
		// People in the field may only lift holds they put on themselves (e.g. "customer not home"). Holds from the
		// workflow or the office, such as an 811 locate, are cleared by the office or the integration.
		if isFieldRole(p.Role) {
			rows, err := tx.Query(ctx, `SELECT type FROM holds WHERE job_id = $1 AND cleared_at IS NULL AND created_by <> $4
           AND (($2::text[] IS NOT NULL AND id = ANY($2)) OR ($3::text[] IS NOT NULL AND type = ANY($3)))`, jobID, holdIDs, types, p.ClientID)
			if err != nil {
				return nil, err
			}
			others, err := collectStringRows(rows)
			if err != nil {
				return nil, err
			}
			if len(others) > 0 {
				var uniq []string
				seen := map[string]bool{}
				for _, o := range others {
					o = strings.ReplaceAll(o, "_", " ")
					if !seen[o] {
						seen[o] = true
						uniq = append(uniq, o)
					}
				}
				return nil, httpx.Forbidden(fmt.Sprintf("only the office can clear %s: you can clear holds you added yourself", strings.Join(uniq, ", ")))
			}
		}
		rows, err := tx.Query(ctx, `UPDATE holds SET cleared_at = now(), cleared_by = $4, clear_note = $5
       WHERE job_id = $1 AND cleared_at IS NULL
         AND (($2::text[] IS NOT NULL AND id = ANY($2)) OR ($3::text[] IS NOT NULL AND type = ANY($3)))
       RETURNING `+holdColumns, jobID, holdIDs, types, p.ClientID, sel.Note)
		if err != nil {
			return nil, err
		}
		cleared, err := collectHolds(rows)
		if err != nil {
			return nil, err
		}
		if len(cleared) == 0 {
			return nil, httpx.Conflict("no_matching_holds", "no open holds matched")
		}
		if err := bumpVersion(ctx, tx, jobID); err != nil {
			return nil, err
		}
		if err := sla.SyncPause(ctx, tx, jobID); err != nil {
			return nil, err
		}
		for _, h := range cleared {
			if err := c.emit(ctx, tx, "hold.cleared", jobID, map[string]any{"hold": ViewOfHold(h)}); err != nil {
				return nil, err
			}
		}
		return cleared, nil
	})
}

func collectStringRows(rows pgx.Rows) ([]string, error) {
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}
