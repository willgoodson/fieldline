// Package usage is time & materials (src/usage): labor hours, material used, equipment time and unit work recorded
// against jobs. Field crews and contractors submit; leads, dispatch or an integration approve or reject. Approved
// entries are locked and feed billing and contractor pay through GET /usage.
package usage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
)

var reviewers = map[string]bool{"admin": true, "dispatcher": true, "department_lead": true, "service": true}

// CodeRow is a usage code.
type CodeRow struct {
	Code        string
	Kind        string
	Name        string
	Unit        string
	Active      bool
	ExternalRef json.RawMessage
	UpdatedAt   time.Time
}

// CodeView is the API shape of a code.
type CodeView struct {
	Code        string          `json:"code"`
	Kind        string          `json:"kind"`
	Name        string          `json:"name"`
	Unit        string          `json:"unit"`
	Active      bool            `json:"active"`
	ExternalRef json.RawMessage `json:"externalRef"`
	UpdatedAt   string          `json:"updatedAt"`
}

// ViewOfCode renders a code.
func ViewOfCode(c *CodeRow) CodeView {
	ref := c.ExternalRef
	if len(ref) == 0 {
		ref = json.RawMessage("null")
	}
	return CodeView{c.Code, c.Kind, c.Name, c.Unit, c.Active, ref, httpx.ISOTime(c.UpdatedAt)}
}

// Row is a usage entry.
type Row struct {
	ID            string
	JobID         string
	OrgID         string
	CrewID        *string
	Code          string
	Kind          string
	Unit          string
	Quantity      string
	WorkDate      string
	Worker        *string
	Notes         *string
	Status        string
	Stage         string
	SubmittedBy   string
	SubmittedAt   time.Time
	ReviewedBy    *string
	ReviewedAt    *time.Time
	ReviewNote    *string
	ClientEntryID *string
	Version       int
	UpdatedAt     time.Time
}

// View is the API shape of an entry (field order as the TypeBox schema).
type View struct {
	ID            string  `json:"id"`
	JobID         string  `json:"jobId"`
	OrgID         string  `json:"orgId"`
	CrewID        *string `json:"crewId"`
	Code          string  `json:"code"`
	Kind          string  `json:"kind"`
	Unit          string  `json:"unit"`
	Quantity      float64 `json:"quantity"`
	WorkDate      string  `json:"workDate"`
	Worker        *string `json:"worker"`
	Notes         *string `json:"notes"`
	Status        string  `json:"status"`
	Stage         string  `json:"stage"`
	SubmittedBy   string  `json:"submittedBy"`
	SubmittedAt   string  `json:"submittedAt"`
	ReviewedBy    *string `json:"reviewedBy"`
	ReviewedAt    *string `json:"reviewedAt"`
	ReviewNote    *string `json:"reviewNote"`
	ClientEntryID *string `json:"clientEntryId"`
	Version       int     `json:"version"`
	UpdatedAt     string  `json:"updatedAt"`
}

// ViewOf renders an entry.
func ViewOf(u *Row) View {
	q, _ := strconv.ParseFloat(u.Quantity, 64)
	return View{u.ID, u.JobID, u.OrgID, u.CrewID, u.Code, u.Kind, u.Unit, q, u.WorkDate, u.Worker, u.Notes, u.Status, u.Stage,
		u.SubmittedBy, httpx.ISOTime(u.SubmittedAt), u.ReviewedBy, httpx.ISOTimePtr(u.ReviewedAt), u.ReviewNote, u.ClientEntryID, u.Version,
		httpx.ISOTime(u.UpdatedAt)}
}

// `work_date` as text keeps it a plain calendar date (no timezone shifts).
const usageCols = `id, job_id, org_id, crew_id, code, kind, unit, quantity::text AS quantity, work_date::text AS work_date, worker, notes,
  status, stage, submitted_by, submitted_at, reviewed_by, reviewed_at, review_note, client_entry_id, version, updated_at`
const usageSelect = `SELECT ` + usageCols + ` FROM usage_entries`

type scanner interface{ Scan(dest ...any) error }

func scanRow(s scanner, extra ...any) (*Row, error) {
	var u Row
	dest := []any{&u.ID, &u.JobID, &u.OrgID, &u.CrewID, &u.Code, &u.Kind, &u.Unit, &u.Quantity, &u.WorkDate, &u.Worker, &u.Notes,
		&u.Status, &u.Stage, &u.SubmittedBy, &u.SubmittedAt, &u.ReviewedBy, &u.ReviewedAt, &u.ReviewNote, &u.ClientEntryID, &u.Version, &u.UpdatedAt}
	if err := s.Scan(append(dest, extra...)...); err != nil {
		return nil, err
	}
	return &u, nil
}

const codeCols = "code, kind, name, unit, active, external_ref, updated_at"

func scanCode(s scanner) (*CodeRow, error) {
	var c CodeRow
	if err := s.Scan(&c.Code, &c.Kind, &c.Name, &c.Unit, &c.Active, &c.ExternalRef, &c.UpdatedAt); err != nil {
		return nil, err
	}
	if len(c.ExternalRef) == 0 {
		c.ExternalRef = nil
	}
	return &c, nil
}

// ListCodes lists billable codes ordered by kind and code.
func ListCodes(ctx context.Context, q db.Querier, kind *string, active *bool) ([]*CodeRow, error) {
	rows, err := q.Query(ctx, `SELECT `+codeCols+` FROM usage_codes WHERE ($1::text IS NULL OR kind = $1) AND ($2::boolean IS NULL OR active = $2) ORDER BY kind, code`, kind, active)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*CodeRow{}
	for rows.Next() {
		c, err := scanCode(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// CodeInput is the body of PUT /usage-codes/{code}.
type CodeInput struct {
	Kind        string          `json:"kind"`
	Name        string          `json:"name"`
	Unit        string          `json:"unit"`
	Active      *bool           `json:"active"`
	ExternalRef json.RawMessage `json:"externalRef"`
}

// UpsertCode creates or updates a code; created reports which.
func UpsertCode(ctx context.Context, q db.Querier, code string, in CodeInput) (*CodeRow, bool, error) {
	prev, err := scanCode(q.QueryRow(ctx, `SELECT `+codeCols+` FROM usage_codes WHERE code = $1`, code))
	if err != nil && !db.IsNoRows(err) {
		return nil, false, err
	}
	if prev != nil && (prev.Kind != in.Kind || prev.Unit != in.Unit) {
		used, err := db.Exists(ctx, q, `SELECT 1 FROM usage_entries WHERE code = $1 AND status <> 'deleted' LIMIT 1`, code)
		if err != nil {
			return nil, false, err
		}
		if used {
			return nil, false, httpx.Conflict("code_in_use", fmt.Sprintf("'%s' already has entries; its kind and unit cannot change (create a new code instead)", code))
		}
	}
	active := true
	if in.Active != nil {
		active = *in.Active
	}
	var ref *string
	if len(in.ExternalRef) > 0 && string(in.ExternalRef) != "null" {
		s := string(in.ExternalRef)
		ref = &s
	}
	c, err := scanCode(q.QueryRow(ctx, `INSERT INTO usage_codes (code, kind, name, unit, active, external_ref) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (code) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name, unit = EXCLUDED.unit,
       active = EXCLUDED.active, external_ref = EXCLUDED.external_ref, updated_at = now()
     RETURNING `+codeCols, code, in.Kind, in.Name, in.Unit, active, ref))
	if err != nil {
		return nil, false, err
	}
	return c, prev == nil, nil
}

// DeleteCode removes a code nothing has used. A code with entries (even deleted ones) stays: deactivate it instead.
func DeleteCode(ctx context.Context, q db.Querier, code string) error {
	ok, err := db.Exists(ctx, q, `SELECT 1 FROM usage_codes WHERE code = $1`, code)
	if err != nil {
		return err
	}
	if !ok {
		return httpx.NotFound(fmt.Sprintf("Code '%s'", code))
	}
	var n int
	if err := q.QueryRow(ctx, `SELECT count(*)::int FROM usage_entries WHERE code = $1`, code).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		return httpx.Conflict("code_in_use", fmt.Sprintf("'%s' has %d time & materials entr%s, so it has to stay. Deactivate it instead.", code, n, map[bool]string{true: "y", false: "ies"}[n == 1]),
			map[string]any{"entries": n})
	}
	_, err = q.Exec(ctx, `DELETE FROM usage_codes WHERE code = $1`, code)
	return err
}

func emit(ctx context.Context, c jobs.Ctx, tx pgx.Tx, typ string, u *Row, data any) error {
	_, err := events.Emit(ctx, tx, events.New{Type: typ, JobID: u.JobID, Actor: c.Principal.Actor(), RequestID: c.RequestID, Data: data})
	return err
}

type usageData struct {
	Usage View `json:"usage"`
}

type updatedData struct {
	Usage       View `json:"usage"`
	Resubmitted bool `json:"resubmitted"`
}

var dateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// assertDate mirrors the TS check: JavaScript's Date.parse accepts any day 1-31 of months 1-12.
func assertDate(d string) error {
	bad := httpx.BadRequest("invalid_date", fmt.Sprintf("workDate must be YYYY-MM-DD, got '%s'", d))
	if !dateRe.MatchString(d) {
		return bad
	}
	y, _ := strconv.Atoi(d[0:4])
	m, _ := strconv.Atoi(d[5:7])
	day, _ := strconv.Atoi(d[8:10])
	if m < 1 || m > 12 || day < 1 || day > 31 {
		return bad
	}
	t := time.Date(y, time.Month(m), day, 0, 0, 0, 0, time.UTC)
	if t.After(time.Now().Add(48 * time.Hour)) {
		return httpx.Unprocessable("future_work_date", "workDate cannot be in the future")
	}
	return nil
}

func activeCode(ctx context.Context, q db.Querier, code string) (*CodeRow, error) {
	c, err := scanCode(q.QueryRow(ctx, `SELECT `+codeCols+` FROM usage_codes WHERE code = $1`, code))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.Unprocessable("unknown_code", fmt.Sprintf("no usage code '%s'", code))
		}
		return nil, err
	}
	if !c.Active {
		return nil, httpx.Unprocessable("code_inactive", fmt.Sprintf("usage code '%s' is no longer active", code))
	}
	return c, nil
}

// resolveOrg picks which org's books an entry lands on: the crew's, the contractor's own, the job's, or the internal org.
func resolveOrg(ctx context.Context, tx pgx.Tx, p *httpx.Principal, assignedOrg *string, crewID *string) (string, error) {
	if crewID != nil {
		var org string
		if err := tx.QueryRow(ctx, "SELECT org_id FROM crews WHERE id = $1", *crewID).Scan(&org); err != nil {
			if db.IsNoRows(err) {
				return "", httpx.Unprocessable("unknown_crew", "crew not found")
			}
			return "", err
		}
		if scope := p.OrgScope(); scope != nil && org != *scope {
			return "", httpx.Forbidden("that crew belongs to another organization")
		}
		return org, nil
	}
	if p.OrgID != nil && *p.OrgID != "" {
		return *p.OrgID, nil
	}
	if assignedOrg != nil && *assignedOrg != "" {
		return *assignedOrg, nil
	}
	var org string
	if err := tx.QueryRow(ctx, `SELECT id FROM orgs WHERE kind = 'internal' ORDER BY created_at LIMIT 1`).Scan(&org); err != nil {
		if db.IsNoRows(err) {
			return "", httpx.Unprocessable("org_required", "no organization to book this entry to")
		}
		return "", err
	}
	return org, nil
}

func lockEntry(ctx context.Context, tx pgx.Tx, id string, p *httpx.Principal) (*Row, error) {
	u, err := scanRow(tx.QueryRow(ctx, usageSelect+" WHERE id = $1 FOR UPDATE", id))
	if err != nil && !db.IsNoRows(err) {
		return nil, err
	}
	if u == nil || u.Status == "deleted" {
		return nil, httpx.NotFound("Usage entry")
	}
	if _, err := jobs.FetchJob(ctx, tx, u.JobID, p); err != nil {
		return nil, err
	}
	if org := p.OrgScope(); org != nil && u.OrgID != *org {
		return nil, httpx.NotFound("Usage entry")
	}
	return u, nil
}

func getEntry(ctx context.Context, q db.Querier, id string) (*Row, error) {
	u, err := scanRow(q.QueryRow(ctx, usageSelect+" WHERE id = $1", id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, nil
		}
		return nil, err
	}
	return u, nil
}

// RecordInput is the body of POST /jobs/{id}/usage.
type RecordInput struct {
	Code          string  `json:"code"`
	Quantity      float64 `json:"quantity"`
	WorkDate      string  `json:"workDate"`
	CrewID        *string `json:"crewId"`
	Worker        *string `json:"worker"`
	Notes         *string `json:"notes"`
	ClientEntryID *string `json:"clientEntryId"`
}

func qtyText(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

// RecordUsage records time or materials against a job; created is false when clientEntryId matched an earlier entry.
func RecordUsage(ctx context.Context, c jobs.Ctx, jobID string, in RecordInput) (*Row, bool, error) {
	p := c.Principal
	if p.Role == "read_only" {
		return nil, false, httpx.Forbidden("read-only clients cannot record usage")
	}
	if err := assertDate(in.WorkDate); err != nil {
		return nil, false, err
	}
	created := true
	entry, err := db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		if in.ClientEntryID != nil {
			prev, err := scanRow(tx.QueryRow(ctx, usageSelect+" WHERE submitted_by = $1 AND client_entry_id = $2", p.ClientID, *in.ClientEntryID))
			if err == nil {
				created = false
				return prev, nil
			} else if !db.IsNoRows(err) {
				return nil, err
			}
		}
		job, err := jobs.FetchJob(ctx, tx, jobID, p)
		if err != nil {
			return nil, err
		}
		if job.StageCategory == "cancelled" {
			return nil, httpx.Conflict("job_closed", "job is cancelled")
		}
		code, err := activeCode(ctx, tx, in.Code)
		if err != nil {
			return nil, err
		}
		orgID, err := resolveOrg(ctx, tx, p, job.AssignedOrgID, in.CrewID)
		if err != nil {
			return nil, err
		}
		id := ids.New("use")
		if _, err := tx.Exec(ctx, `INSERT INTO usage_entries (id, job_id, org_id, crew_id, code, kind, unit, quantity, work_date, worker, notes, status, stage, submitted_by, client_entry_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, $9::date, $10, $11, 'submitted', $12, $13, $14)`,
			id, jobID, orgID, in.CrewID, code.Code, code.Kind, code.Unit, qtyText(in.Quantity), in.WorkDate, in.Worker, in.Notes, job.Stage, p.ClientID, in.ClientEntryID); err != nil {
			return nil, err
		}
		e, err := getEntry(ctx, tx, id)
		if err != nil {
			return nil, err
		}
		return e, emit(ctx, c, tx, "usage.recorded", e, usageData{ViewOf(e)})
	})
	if err != nil {
		return nil, false, err
	}
	return entry, created, nil
}

// Opt is an optional, nullable JSON field: Set is false when the key was absent.
type Opt[T any] struct {
	Set bool
	Val *T
}

// UnmarshalJSON records that the key was present, with a nil Val for null.
func (o *Opt[T]) UnmarshalJSON(b []byte) error {
	o.Set = true
	if string(b) == "null" {
		o.Val = nil
		return nil
	}
	var v T
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	o.Val = &v
	return nil
}

// UpdateInput is the body of PATCH /usage/{id} (also the updateUsage sync command).
type UpdateInput struct {
	Code     *string     `json:"code"`
	Quantity *float64    `json:"quantity"`
	WorkDate *string     `json:"workDate"`
	CrewID   Opt[string] `json:"crewId"`
	Worker   Opt[string] `json:"worker"`
	Notes    Opt[string] `json:"notes"`
}

func versionMismatch(u *Row, expected int) *httpx.Error {
	return httpx.PreconditionFailed(fmt.Sprintf("entry is at version %d, request expected %d", u.Version, expected), map[string]any{"currentVersion": u.Version})
}

// UpdateUsage corrects an entry; correcting a rejected entry resubmits it.
func UpdateUsage(ctx context.Context, c jobs.Ctx, id string, patch UpdateInput, expected *int) (*Row, error) {
	p := c.Principal
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		u, err := lockEntry(ctx, tx, id, p)
		if err != nil {
			return nil, err
		}
		if expected != nil && *expected != u.Version {
			return nil, versionMismatch(u, *expected)
		}
		if u.SubmittedBy != p.ClientID && !reviewers[p.Role] {
			return nil, httpx.Forbidden("only the submitter or a reviewer can change this entry")
		}
		if u.Status == "approved" {
			return nil, httpx.Conflict("usage_locked", "approved entries are locked; ask a reviewer to reject it first")
		}
		var code *CodeRow
		if patch.Code != nil && *patch.Code != "" {
			if code, err = activeCode(ctx, tx, *patch.Code); err != nil {
				return nil, err
			}
		}
		if patch.WorkDate != nil && *patch.WorkDate != "" {
			if err := assertDate(*patch.WorkDate); err != nil {
				return nil, err
			}
		}
		job, err := jobs.FetchJob(ctx, tx, u.JobID, nil)
		if err != nil {
			return nil, err
		}
		orgID := u.OrgID
		if patch.CrewID.Set {
			if orgID, err = resolveOrg(ctx, tx, p, job.AssignedOrgID, patch.CrewID.Val); err != nil {
				return nil, err
			}
		}
		pick := func(o Opt[string], cur *string) *string {
			if o.Set {
				return o.Val
			}
			return cur
		}
		codeV, kind, unit := u.Code, u.Kind, u.Unit
		if code != nil {
			codeV, kind, unit = code.Code, code.Kind, code.Unit
		}
		qty := u.Quantity
		if patch.Quantity != nil {
			qty = qtyText(*patch.Quantity)
		}
		wd := u.WorkDate
		if patch.WorkDate != nil {
			wd = *patch.WorkDate
		}
		if _, err := tx.Exec(ctx, `UPDATE usage_entries SET code = $2, kind = $3, unit = $4, quantity = $5::numeric, work_date = $6::date, crew_id = $7, org_id = $8,
              worker = $9, notes = $10, status = 'submitted', reviewed_by = NULL, reviewed_at = NULL,
              review_note = NULL,
              version = version + 1, updated_at = now()
       WHERE id = $1`, id, codeV, kind, unit, qty, wd, pick(patch.CrewID, u.CrewID), orgID, pick(patch.Worker, u.Worker), pick(patch.Notes, u.Notes)); err != nil {
			return nil, err
		}
		updated, err := getEntry(ctx, tx, id)
		if err != nil {
			return nil, err
		}
		return updated, emit(ctx, c, tx, "usage.updated", updated, updatedData{ViewOf(updated), u.Status == "rejected"})
	})
}

// DeleteUsage withdraws an entry that is not approved.
func DeleteUsage(ctx context.Context, c jobs.Ctx, id string) error {
	p := c.Principal
	return db.WithTx(ctx, c.DB, func(tx pgx.Tx) error {
		u, err := lockEntry(ctx, tx, id, p)
		if err != nil {
			return err
		}
		if u.SubmittedBy != p.ClientID && !reviewers[p.Role] {
			return httpx.Forbidden("only the submitter or a reviewer can delete this entry")
		}
		if u.Status == "approved" {
			return httpx.Conflict("usage_locked", "approved entries cannot be deleted")
		}
		if _, err := tx.Exec(ctx, `UPDATE usage_entries SET status = 'deleted', version = version + 1, updated_at = now() WHERE id = $1`, id); err != nil {
			return err
		}
		d, err := getEntry(ctx, tx, id)
		if err != nil {
			return err
		}
		return emit(ctx, c, tx, "usage.deleted", d, usageData{ViewOf(d)})
	})
}

// ReviewInput is the body of the review routes.
type ReviewInput struct {
	Decision string  `json:"decision"`
	Note     *string `json:"note"`
}

func reviewTx(ctx context.Context, c jobs.Ctx, tx pgx.Tx, id string, in ReviewInput, expected *int) (*Row, error) {
	p := c.Principal
	if !reviewers[p.Role] {
		return nil, httpx.Forbidden(fmt.Sprintf("role '%s' cannot review time & materials", p.Role))
	}
	u, err := lockEntry(ctx, tx, id, p)
	if err != nil {
		return nil, err
	}
	if expected != nil && *expected != u.Version {
		return nil, versionMismatch(u, *expected)
	}
	if u.SubmittedBy == p.ClientID && p.Role != "admin" {
		return nil, httpx.Forbidden("you cannot review your own entry")
	}
	if in.Decision == "reject" && (in.Note == nil || strings.TrimSpace(*in.Note) == "") {
		return nil, httpx.Unprocessable("note_required", "say why the entry is rejected so it can be fixed")
	}
	status := "rejected"
	if in.Decision == "approve" {
		status = "approved"
	}
	if u.Status == status {
		return u, nil // repeat of the same decision
	}
	if u.Status == "approved" {
		return nil, httpx.Conflict("usage_locked", "entry is already approved")
	}
	if _, err := tx.Exec(ctx, `UPDATE usage_entries SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, version = version + 1, updated_at = now() WHERE id = $1`,
		id, status, p.ClientID, in.Note); err != nil {
		return nil, err
	}
	reviewed, err := getEntry(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	typ := "usage.rejected"
	if status == "approved" {
		typ = "usage.approved"
	}
	return reviewed, emit(ctx, c, tx, typ, reviewed, usageData{ViewOf(reviewed)})
}

// ReviewUsage approves or rejects one entry.
func ReviewUsage(ctx context.Context, c jobs.Ctx, id string, in ReviewInput, expected *int) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) { return reviewTx(ctx, c, tx, id, in, expected) })
}

// ReviewResult is one entry's outcome in a bulk review.
type ReviewResult struct {
	ID    string       `json:"id"`
	OK    bool         `json:"ok"`
	Entry *View        `json:"entry,omitempty"`
	Error *ReviewError `json:"error,omitempty"`
}

// ReviewError is why one entry of a bulk review failed.
type ReviewError struct {
	Status int    `json:"status"`
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

// ReviewMany reviews many entries; each succeeds or fails on its own.
func ReviewMany(ctx context.Context, c jobs.Ctx, idList []string, in ReviewInput) ([]ReviewResult, error) {
	out := make([]ReviewResult, 0, len(idList))
	for _, id := range idList {
		e, err := db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) { return reviewTx(ctx, c, tx, id, in, nil) })
		if err != nil {
			var he *httpx.Error
			if !errors.As(err, &he) {
				return nil, err
			}
			out = append(out, ReviewResult{ID: id, Error: &ReviewError{he.Status, he.Code, he.Title}})
			continue
		}
		v := ViewOf(e)
		out = append(out, ReviewResult{ID: id, OK: true, Entry: &v})
	}
	return out, nil
}

// Get loads one entry; 404 when missing, deleted, or outside the caller's scope.
func Get(ctx context.Context, q db.Querier, id string, p *httpx.Principal) (*Row, error) {
	u, err := getEntry(ctx, q, id)
	if err != nil {
		return nil, err
	}
	if u == nil || u.Status == "deleted" {
		return nil, httpx.NotFound("Usage entry")
	}
	if _, err := jobs.FetchJob(ctx, q, u.JobID, p); err != nil {
		return nil, err
	}
	if org := p.OrgScope(); org != nil && u.OrgID != *org {
		return nil, httpx.NotFound("Usage entry")
	}
	return u, nil
}

// ListJob lists a job's entries.
func ListJob(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal, includeDeleted bool) ([]*Row, error) {
	if _, err := jobs.FetchJob(ctx, q, jobID, p); err != nil {
		return nil, err
	}
	rows, err := q.Query(ctx, usageSelect+` WHERE job_id = $1 AND ($2 OR status <> 'deleted') AND ($3::text IS NULL OR org_id = $3) ORDER BY work_date, id`,
		jobID, includeDeleted, p.OrgScope())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Row{}
	for rows.Next() {
		u, err := scanRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// Query filters GET /usage.
type Query struct {
	Status      *string
	OrgID       *string
	JobID       *string
	Code        *string
	Kind        *string
	From, To    *string
	Cursor      *string
	Limit       *int
	SubmittedBy *string
	Order       *string
}

// ListItem is an entry with its job number.
type ListItem struct {
	View
	JobNumber string `json:"jobNumber"`
}

// ListResult is a page of GET /usage.
type ListResult struct {
	Items      []ListItem `json:"items"`
	NextCursor *string    `json:"nextCursor"`
}

// List exports across jobs, oldest first, cursor-paged by id. Contractors only ever see their org's entries.
func List(ctx context.Context, q db.Querier, p *httpx.Principal, f Query) (*ListResult, error) {
	org := p.OrgScope()
	if org != nil && f.OrgID != nil && *f.OrgID != *org {
		return &ListResult{Items: []ListItem{}}, nil
	}
	limit := 200
	if f.Limit != nil {
		limit = min(*f.Limit, 1000)
	}
	statuses := []string{"submitted", "approved", "rejected"}
	if f.Status != nil && *f.Status != "" {
		statuses = nil
		for _, s := range strings.Split(*f.Status, ",") {
			statuses = append(statuses, strings.TrimSpace(s))
		}
	}
	submittedBy := f.SubmittedBy
	if submittedBy != nil && *submittedBy == "me" {
		submittedBy = &p.ClientID
	}
	// In-house technicians see their own entries and their crews', not the whole company's.
	var techOnly *string
	if p.Role == "technician" {
		techOnly = &p.ClientID
	}
	orgArg := org
	if orgArg == nil {
		orgArg = f.OrgID
	}
	newest := f.Order != nil && *f.Order == "newest"
	rows, err := q.Query(ctx, `SELECT u.id, u.job_id, u.org_id, u.crew_id, u.code, u.kind, u.unit, u.quantity, u.work_date, u.worker, u.notes,
       u.status, u.stage, u.submitted_by, u.submitted_at, u.reviewed_by, u.reviewed_at, u.review_note, u.client_entry_id, u.version, u.updated_at,
       j.number AS job_number FROM (`+usageSelect+`) u JOIN jobs j ON j.id = u.job_id
     WHERE u.status = ANY($1) AND ($2::text IS NULL OR u.org_id = $2) AND ($3::text IS NULL OR u.job_id = $3)
       AND ($4::text IS NULL OR u.code = $4) AND ($5::text IS NULL OR u.kind = $5)
       AND ($6::date IS NULL OR u.work_date::date >= $6) AND ($7::date IS NULL OR u.work_date::date <= $7)
       AND ($8::text IS NULL OR (CASE WHEN $11 THEN u.id < $8 ELSE u.id > $8 END))
       AND ($10::text IS NULL OR u.submitted_by = $10)
       AND ($12::text IS NULL OR u.submitted_by = $12 OR u.crew_id IN (SELECT crew_id FROM crew_members WHERE client_id = $12))
     ORDER BY CASE WHEN $11 THEN NULL ELSE u.id END ASC, u.id DESC LIMIT $9`,
		statuses, orgArg, f.JobID, f.Code, f.Kind, f.From, f.To, f.Cursor, limit+1, submittedBy, newest, techOnly)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []ListItem
	for rows.Next() {
		var jn string
		u, err := scanRow(rows, &jn)
		if err != nil {
			return nil, err
		}
		items = append(items, ListItem{ViewOf(u), jn})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	res := &ListResult{Items: []ListItem{}}
	if len(items) > limit {
		res.Items = items[:limit]
		last := items[limit-1].ID
		res.NextCursor = &last
	} else if items != nil {
		res.Items = items
	}
	return res, nil
}
