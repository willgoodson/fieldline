// Package workflow holds workflow definitions and versions (src/workflow): definition validation, the guard engine
// and the repository for drafts, publishing, retiring, restoring and deleting. Jobs are moved between versions by
// the jobs package (it needs job views).
package workflow

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
)

// Row is a workflow version.
type Row struct {
	ID          string
	Key         string
	Version     int
	Name        string
	Status      string // draft, published, retired
	Definition  json.RawMessage
	CreatedAt   time.Time
	PublishedAt *time.Time
}

// Def parses the stored definition.
func (r *Row) Def() (*Definition, error) { return ParseDefinition(r.Definition) }

// View is the API shape of a workflow version.
type View struct {
	ID          string          `json:"id"`
	Key         string          `json:"key"`
	Version     int             `json:"version"`
	Name        string          `json:"name"`
	Status      string          `json:"status"`
	Definition  json.RawMessage `json:"definition"`
	CreatedAt   string          `json:"createdAt"`
	PublishedAt *string         `json:"publishedAt"`
}

// ViewOf renders a workflow version.
func ViewOf(w *Row) View {
	return View{ID: w.ID, Key: w.Key, Version: w.Version, Name: w.Name, Status: w.Status, Definition: w.Definition,
		CreatedAt: httpx.ISOTime(w.CreatedAt), PublishedAt: httpx.ISOTimePtr(w.PublishedAt)}
}

const columns = "id, key, version, name, status, definition, created_at, published_at"

func scan(row pgx.Row) (*Row, error) {
	var w Row
	if err := row.Scan(&w.ID, &w.Key, &w.Version, &w.Name, &w.Status, &w.Definition, &w.CreatedAt, &w.PublishedAt); err != nil {
		if db.IsNoRows(err) {
			return nil, nil
		}
		return nil, err
	}
	return &w, nil
}

// GetByID loads a workflow version; 404 when missing.
func GetByID(ctx context.Context, q db.Querier, id string) (*Row, error) {
	w, err := scan(q.QueryRow(ctx, `SELECT `+columns+` FROM workflows WHERE id = $1`, id))
	if err != nil {
		return nil, err
	}
	if w == nil {
		return nil, httpx.NotFound("Workflow")
	}
	return w, nil
}

// LatestPublished is the newest published version of a workflow, or nil.
func LatestPublished(ctx context.Context, q db.Querier, key string) (*Row, error) {
	return scan(q.QueryRow(ctx, `SELECT `+columns+` FROM workflows WHERE key = $1 AND status = 'published' ORDER BY version DESC LIMIT 1`, key))
}

// GetVersion is one version of a workflow, or nil.
func GetVersion(ctx context.Context, q db.Querier, key string, version int) (*Row, error) {
	return scan(q.QueryRow(ctx, `SELECT `+columns+` FROM workflows WHERE key = $1 AND version = $2`, key, version))
}

// Draft is the editable draft of a workflow, or nil.
func Draft(ctx context.Context, q db.Querier, key string) (*Row, error) {
	return scan(q.QueryRow(ctx, `SELECT `+columns+` FROM workflows WHERE key = $1 AND status = 'draft'`, key))
}

// ListEntry is one workflow in GET /workflows. Versions is the JSON the database builds.
type ListEntry struct {
	Key      string          `json:"key"`
	Name     string          `json:"name"`
	Versions json.RawMessage `json:"versions"`
}

// List lists workflows with their versions.
func List(ctx context.Context, q db.Querier) ([]ListEntry, error) {
	rows, err := q.Query(ctx, `SELECT key, (array_agg(name ORDER BY version DESC))[1] AS name,
            json_agg(json_build_object('version', version, 'status', status, 'publishedAt', published_at) ORDER BY version) AS versions
     FROM workflows GROUP BY key ORDER BY key`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ListEntry{}
	for rows.Next() {
		var e ListEntry
		if err := rows.Scan(&e.Key, &e.Name, &e.Versions); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func keySet(ctx context.Context, q db.Querier, sql string) (map[string]bool, error) {
	rows, err := q.Query(ctx, sql)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return nil, err
		}
		out[k] = true
	}
	return out, rows.Err()
}

// KnownJobTypes is every job type key.
func KnownJobTypes(ctx context.Context, q db.Querier) (map[string]bool, error) {
	return keySet(ctx, q, "SELECT key FROM job_types")
}

// KnownDepartments is every department key.
func KnownDepartments(ctx context.Context, q db.Querier) (map[string]bool, error) {
	return keySet(ctx, q, "SELECT key FROM departments")
}

func problemsOf(ctx context.Context, q db.Querier, definition json.RawMessage) ([]Problem, error) {
	var def any
	if err := json.Unmarshal(definition, &def); err != nil {
		return []Problem{{Path: "/", Message: "must be object"}}, nil
	}
	depts, err := KnownDepartments(ctx, q)
	if err != nil {
		return nil, err
	}
	types, err := KnownJobTypes(ctx, q)
	if err != nil {
		return nil, err
	}
	return ValidateDefinition(def, depts, types), nil
}

func invalid(problems []Problem) *httpx.Error {
	return httpx.Unprocessable("invalid_workflow", "Workflow definition is invalid", map[string]any{"problems": problems})
}

// SaveDraft creates or replaces the single editable draft for a workflow key (422 invalid_workflow when the
// definition is not valid).
func SaveDraft(ctx context.Context, tx pgx.Tx, key, name string, definition json.RawMessage) (*Row, error) {
	problems, err := problemsOf(ctx, tx, definition)
	if err != nil {
		return nil, err
	}
	if len(problems) > 0 {
		return nil, invalid(problems)
	}
	// Serialize draft creation per key.
	if err := db.XactLockText(ctx, tx, "workflow:"+key); err != nil {
		return nil, err
	}
	existing, err := Draft(ctx, tx, key)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return scan(tx.QueryRow(ctx, `UPDATE workflows SET name = $2, definition = $3 WHERE id = $1 RETURNING `+columns, existing.ID, name, string(definition)))
	}
	var max *int
	if err := tx.QueryRow(ctx, "SELECT max(version) FROM workflows WHERE key = $1", key).Scan(&max); err != nil {
		return nil, err
	}
	version := 1
	if max != nil {
		version = *max + 1
	}
	return scan(tx.QueryRow(ctx, `INSERT INTO workflows (id, key, version, name, status, definition) VALUES ($1, $2, $3, $4, 'draft', $5) RETURNING `+columns,
		ids.New("wf"), key, version, name, string(definition)))
}

// PublishDraft publishes the draft and emits workflow.published. Existing jobs stay on their version.
func PublishDraft(ctx context.Context, tx pgx.Tx, key string, actor httpx.Actor, requestID string) (*Row, error) {
	draft, err := Draft(ctx, tx, key)
	if err != nil {
		return nil, err
	}
	if draft == nil {
		return nil, httpx.NotFound("Draft for workflow '" + key + "'")
	}
	problems, err := problemsOf(ctx, tx, draft.Definition)
	if err != nil {
		return nil, err
	}
	if len(problems) > 0 {
		return nil, invalid(problems)
	}
	published, err := scan(tx.QueryRow(ctx, `UPDATE workflows SET status = 'published', published_at = now() WHERE id = $1 RETURNING `+columns, draft.ID))
	if err != nil {
		return nil, err
	}
	_, err = events.Emit(ctx, tx, events.New{Type: "workflow.published", Subject: "workflow:" + key, Actor: actor, RequestID: requestID,
		Data: map[string]any{"workflow": map[string]any{"id": published.ID, "key": key, "version": published.Version, "name": published.Name}}})
	return published, err
}

var keyPattern = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

// AssertKey checks a workflow key's format.
func AssertKey(key string) error {
	if !keyPattern.MatchString(key) {
		return httpx.BadRequest("invalid_key", "workflow key must match ^[a-z][a-z0-9_]*$")
	}
	return nil
}

// DiscardDraft deletes the draft; 404 when there is none.
func DiscardDraft(ctx context.Context, tx pgx.Tx, key string) error {
	tag, err := tx.Exec(ctx, `DELETE FROM workflows WHERE key = $1 AND status = 'draft'`, key)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpx.NotFound("Draft for workflow '" + key + "'")
	}
	return nil
}

// VersionUse is the open and active jobs on one version, per stage.
type VersionUse struct {
	Version  int            `json:"version"`
	OpenJobs int            `json:"openJobs"`
	Stages   map[string]int `json:"stages"`
}

// JobsByVersion counts open and active jobs per version and stage: what a migration would touch.
func JobsByVersion(ctx context.Context, q db.Querier, key string) ([]VersionUse, error) {
	rows, err := q.Query(ctx, `SELECT w.version, j.stage, count(*)::int AS jobs FROM jobs j JOIN workflows w ON w.id = j.workflow_id
     WHERE w.key = $1 AND j.stage_category IN ('open', 'active') GROUP BY w.version, j.stage ORDER BY w.version, j.stage`, key)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []VersionUse{}
	idx := map[int]int{}
	for rows.Next() {
		var version, jobs int
		var stage string
		if err := rows.Scan(&version, &stage, &jobs); err != nil {
			return nil, err
		}
		i, ok := idx[version]
		if !ok {
			i = len(out)
			idx[version] = i
			out = append(out, VersionUse{Version: version, Stages: map[string]int{}})
		}
		out[i].OpenJobs += jobs
		out[i].Stages[stage] = jobs
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Lifecycle: retire, restore, delete
// ---------------------------------------------------------------------------

func collectInts(rows pgx.Rows) ([]int, error) {
	defer rows.Close()
	out := []int{}
	for rows.Next() {
		var n int
		if err := rows.Scan(&n); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	sort.Ints(out)
	return out, rows.Err()
}

func collectStrings(rows pgx.Rows) ([]string, error) {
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

// RetireResult is the body of POST /workflows/{key}/retire.
type RetireResult struct {
	Key                 string   `json:"key"`
	RetiredVersions     []int    `json:"retiredVersions"`
	DeactivatedJobTypes []string `json:"deactivatedJobTypes"`
	OpenJobs            int      `json:"openJobs"`
}

// Retire stops new jobs from starting on a workflow. Jobs already running keep their version and carry on. The
// job types that use it are switched off at the same time, so nobody picks a job type that would fail.
func Retire(ctx context.Context, tx pgx.Tx, key string, actor httpx.Actor, requestID string) (*RetireResult, error) {
	rows, err := tx.Query(ctx, `UPDATE workflows SET status = 'retired' WHERE key = $1 AND status = 'published' RETURNING version`, key)
	if err != nil {
		return nil, err
	}
	versions, err := collectInts(rows)
	if err != nil {
		return nil, err
	}
	if len(versions) == 0 {
		has, err := db.Exists(ctx, tx, "SELECT 1 FROM workflows WHERE key = $1", key)
		if err != nil {
			return nil, err
		}
		if !has {
			return nil, httpx.NotFound("Workflow '" + key + "'")
		}
		return nil, httpx.Conflict("not_published", fmt.Sprintf("workflow '%s' has no published version to retire", key))
	}
	trows, err := tx.Query(ctx, `UPDATE job_types SET active = false, updated_at = now() WHERE workflow_key = $1 AND active RETURNING key`, key)
	if err != nil {
		return nil, err
	}
	types, err := collectStrings(trows)
	if err != nil {
		return nil, err
	}
	var open int
	if err := tx.QueryRow(ctx, `SELECT count(*)::int FROM jobs j JOIN workflows w ON w.id = j.workflow_id WHERE w.key = $1 AND j.stage_category IN ('open', 'active')`, key).Scan(&open); err != nil {
		return nil, err
	}
	// The event lists versions in the order the UPDATE returned them.
	_, err = events.Emit(ctx, tx, events.New{Type: "workflow.retired", Subject: "workflow:" + key, Actor: actor, RequestID: requestID,
		Data: map[string]any{"workflow": map[string]any{"key": key, "versions": versions}, "deactivatedJobTypes": types, "openJobs": open}})
	if err != nil {
		return nil, err
	}
	return &RetireResult{Key: key, RetiredVersions: versions, DeactivatedJobTypes: types, OpenJobs: open}, nil
}

// RestoreResult is the body of POST /workflows/{key}/restore.
type RestoreResult struct {
	Key              string `json:"key"`
	RestoredVersions []int  `json:"restoredVersions"`
}

// Restore undoes a retire: its versions are published again. Job types stay switched off until an admin turns
// them back on.
func Restore(ctx context.Context, tx pgx.Tx, key string, actor httpx.Actor, requestID string) (*RestoreResult, error) {
	rows, err := tx.Query(ctx, `UPDATE workflows SET status = 'published' WHERE key = $1 AND status = 'retired' RETURNING version`, key)
	if err != nil {
		return nil, err
	}
	versions, err := collectInts(rows)
	if err != nil {
		return nil, err
	}
	if len(versions) == 0 {
		return nil, httpx.Conflict("not_retired", fmt.Sprintf("workflow '%s' is not retired", key))
	}
	_, err = events.Emit(ctx, tx, events.New{Type: "workflow.restored", Subject: "workflow:" + key, Actor: actor, RequestID: requestID,
		Data: map[string]any{"workflow": map[string]any{"key": key, "versions": versions}}})
	if err != nil {
		return nil, err
	}
	return &RestoreResult{Key: key, RestoredVersions: versions}, nil
}

// Delete removes a workflow and all its versions. Only allowed while nothing depends on it: no job was ever
// created on it (the audit trail needs the version a job ran under) and no job type points at it. Otherwise
// retire it.
func Delete(ctx context.Context, tx pgx.Tx, key string, actor httpx.Actor, requestID string) error {
	if err := db.XactLockText(ctx, tx, "workflow:"+key); err != nil {
		return err
	}
	exists, err := db.Exists(ctx, tx, "SELECT 1 FROM workflows WHERE key = $1", key)
	if err != nil {
		return err
	}
	if !exists {
		return httpx.NotFound("Workflow '" + key + "'")
	}
	var jobs int
	var types []string
	err = tx.QueryRow(ctx, `SELECT (SELECT count(*)::int FROM jobs j JOIN workflows w ON w.id = j.workflow_id WHERE w.key = $1) AS jobs,
            COALESCE((SELECT array_agg(key ORDER BY key) FROM job_types WHERE workflow_key = $1), '{}') AS types`, key).Scan(&jobs, &types)
	if err != nil {
		return err
	}
	if jobs > 0 || len(types) > 0 {
		why := ""
		if jobs > 0 {
			why = fmt.Sprintf("%d job(s) were created on it", jobs)
		}
		if len(types) > 0 {
			if why != "" {
				why += " and "
			}
			why += fmt.Sprintf("job type(s) %s use it", joinComma(types))
		}
		if types == nil {
			types = []string{}
		}
		return httpx.Conflict("workflow_in_use", fmt.Sprintf("cannot delete '%s': %s. Retire it instead, or move the job types to another workflow first.", key, why),
			map[string]any{"jobs": jobs, "jobTypes": types})
	}
	tag, err := tx.Exec(ctx, "DELETE FROM workflows WHERE key = $1", key)
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.New{Type: "workflow.deleted", Subject: "workflow:" + key, Actor: actor, RequestID: requestID,
		Data: map[string]any{"workflow": map[string]any{"key": key, "versions": tag.RowsAffected()}}})
	return err
}

func joinComma(s []string) string {
	out := ""
	for i, x := range s {
		if i > 0 {
			out += ", "
		}
		out += x
	}
	return out
}
