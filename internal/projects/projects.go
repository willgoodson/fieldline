// Package projects is the projects module (src/projects): job dependencies and the rollup over a parent job's
// children.
package projects

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// Roles that may change how jobs relate to each other.
var planners = []string{"admin", "dispatcher", "department_lead", "service"}

// DependencyView is one edge as the caller may see it.
type DependencyView struct {
	JobID  string `json:"jobId"`
	Number string `json:"number"`
	// Title is null when the caller cannot see that job (another org's work).
	Title      *string `json:"title"`
	JobType    string  `json:"jobType"`
	Stage      *string `json:"stage"`
	Category   string  `json:"category"`
	Department *string `json:"department"`
	// Satisfied: the depended-on job is done. A cancelled dependency never counts as met.
	Satisfied bool    `json:"satisfied"`
	Note      *string `json:"note"`
	CreatedAt string  `json:"createdAt"`
}

// Dependencies is GET /jobs/{id}/dependencies.
type Dependencies struct {
	DependsOn []DependencyView `json:"dependsOn"`
	Blocking  []DependencyView `json:"blocking"`
	Ready     bool             `json:"ready"`
}

const depColumns = `j.id, j.number, j.title, j.job_type, j.stage, j.stage_category, j.department, j.assigned_org_id, d.note, d.created_at`

func queryDeps(ctx context.Context, q db.Querier, p *httpx.Principal, sql, jobID string) ([]DependencyView, error) {
	rows, err := q.Query(ctx, sql, jobID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	org := p.OrgScope()
	out := []DependencyView{}
	for rows.Next() {
		var (
			id, number, title, jobType, stage, category string
			department, assignedOrg, note               *string
			createdAt                                   time.Time
		)
		if err := rows.Scan(&id, &number, &title, &jobType, &stage, &category, &department, &assignedOrg, &note, &createdAt); err != nil {
			return nil, err
		}
		visible := org == nil || (assignedOrg != nil && *assignedOrg == *org)
		v := DependencyView{JobID: id, Number: number, JobType: jobType, Category: category, Department: department,
			Satisfied: category == "done", Note: note, CreatedAt: httpx.ISOTime(createdAt)}
		if visible {
			v.Title, v.Stage = &title, &stage
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// ListDependencies is what the job waits on and what waits on it.
func ListDependencies(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal) (*Dependencies, error) {
	if _, err := jobs.FetchJob(ctx, q, jobID, p); err != nil {
		return nil, err
	}
	on, err := queryDeps(ctx, q, p, "SELECT "+depColumns+" FROM job_dependencies d JOIN jobs j ON j.id = d.depends_on_id WHERE d.job_id = $1 ORDER BY j.number", jobID)
	if err != nil {
		return nil, err
	}
	blocking, err := queryDeps(ctx, q, p, "SELECT "+depColumns+" FROM job_dependencies d JOIN jobs j ON j.id = d.job_id WHERE d.depends_on_id = $1 ORDER BY j.number", jobID)
	if err != nil {
		return nil, err
	}
	ready := true
	for _, d := range on {
		if !d.Satisfied {
			ready = false
		}
	}
	return &Dependencies{DependsOn: on, Blocking: blocking, Ready: ready}, nil
}

func isPlanner(role string) bool { return slices.Contains(planners, role) }

// AddDependency makes jobID wait for dependsOnID. created is false when the edge already existed.
func AddDependency(ctx context.Context, c jobs.Ctx, jobID, dependsOnID string, note *string) (created bool, deps *Dependencies, err error) {
	p := c.Principal
	if !isPlanner(p.Role) {
		return false, nil, httpx.Forbidden("role '" + p.Role + "' cannot change job dependencies")
	}
	if jobID == dependsOnID {
		return false, nil, httpx.Unprocessable("dependency_cycle", "a job cannot depend on itself")
	}
	err = db.WithTx(ctx, c.DB, func(tx pgx.Tx) error {
		job, err := jobs.FetchJob(ctx, tx, jobID, p)
		if err != nil {
			return err
		}
		if _, err := jobs.FetchJob(ctx, tx, dependsOnID, p); err != nil {
			return err
		}
		if job.StageCategory == "done" || job.StageCategory == "cancelled" {
			return httpx.Unprocessable("job_closed", "job is "+job.StageCategory+"; dependencies can no longer change")
		}
		// Serialise dependency edits so two concurrent inserts cannot form a cycle together.
		if err := db.XactLock(ctx, tx, 727003); err != nil {
			return err
		}
		// Adding jobID -> dependsOnID closes a loop if jobID is already reachable from dependsOnID.
		cycle, err := db.Exists(ctx, tx,
			`WITH RECURSIVE reach AS (
         SELECT depends_on_id AS id FROM job_dependencies WHERE job_id = $1
         UNION SELECT d.depends_on_id FROM job_dependencies d JOIN reach r ON d.job_id = r.id)
       SELECT 1 FROM reach WHERE id = $2`, dependsOnID, jobID)
		if err != nil {
			return err
		}
		if cycle {
			return httpx.Unprocessable("dependency_cycle", "that dependency would create a cycle")
		}
		tag, err := tx.Exec(ctx, "INSERT INTO job_dependencies (job_id, depends_on_id, note, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
			jobID, dependsOnID, note, p.ClientID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			if _, err := events.Emit(ctx, tx, events.New{Type: "job.dependency_added", JobID: jobID, Actor: p.Actor(), RequestID: c.RequestID,
				Data: map[string]any{"jobId": jobID, "dependsOnId": dependsOnID, "note": note}}); err != nil {
				return err
			}
		}
		created = tag.RowsAffected() == 1
		deps, err = ListDependencies(ctx, tx, jobID, p)
		return err
	})
	if err != nil {
		return false, nil, err
	}
	return created, deps, nil
}

// RemoveDependency deletes an edge.
func RemoveDependency(ctx context.Context, c jobs.Ctx, jobID, dependsOnID string) error {
	p := c.Principal
	if !isPlanner(p.Role) {
		return httpx.Forbidden("role '" + p.Role + "' cannot change job dependencies")
	}
	return db.WithTx(ctx, c.DB, func(tx pgx.Tx) error {
		if _, err := jobs.FetchJob(ctx, tx, jobID, p); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, "DELETE FROM job_dependencies WHERE job_id = $1 AND depends_on_id = $2", jobID, dependsOnID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpx.NotFound("Dependency")
		}
		_, err = events.Emit(ctx, tx, events.New{Type: "job.dependency_removed", JobID: jobID, Actor: p.Actor(), RequestID: c.RequestID,
			Data: map[string]any{"jobId": jobID, "dependsOnId": dependsOnID}})
		return err
	})
}

// CategoryCounts is a count of jobs per stage category.
type CategoryCounts struct {
	Open      int `json:"open"`
	Active    int `json:"active"`
	Done      int `json:"done"`
	Cancelled int `json:"cancelled"`
}

func (c *CategoryCounts) add(cat string) {
	switch cat {
	case "open":
		c.Open++
	case "active":
		c.Active++
	case "done":
		c.Done++
	case "cancelled":
		c.Cancelled++
	}
}

// TypeCounts is the per job type count.
type TypeCounts struct {
	Total int `json:"total"`
	Done  int `json:"done"`
}

// ordered is a JSON object that keeps insertion order (a JavaScript object does).
type ordered[T any] struct {
	keys []string
	m    map[string]*T
}

func newOrdered[T any]() *ordered[T] { return &ordered[T]{m: map[string]*T{}} }

func (o *ordered[T]) at(k string) *T {
	if v, ok := o.m[k]; ok {
		return v
	}
	v := new(T)
	o.m[k] = v
	o.keys = append(o.keys, k)
	return v
}

func (o *ordered[T]) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, k := range o.keys {
		if i > 0 {
			b.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		vb, err := json.Marshal(o.m[k])
		if err != nil {
			return nil, err
		}
		b.Write(kb)
		b.WriteByte(':')
		b.Write(vb)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// RollupChildren is the children block of the rollup.
type RollupChildren struct {
	Total int `json:"total"`
	CategoryCounts
	PercentComplete int                      `json:"percentComplete"`
	ByDepartment    *ordered[CategoryCounts] `json:"byDepartment"`
	ByJobType       *ordered[TypeCounts]     `json:"byJobType"`
}

// RollupItem is one child.
type RollupItem struct {
	ID         string   `json:"id"`
	Number     string   `json:"number"`
	Title      string   `json:"title"`
	JobType    string   `json:"jobType"`
	Stage      string   `json:"stage"`
	Category   string   `json:"category"`
	Department *string  `json:"department"`
	OpenHolds  int      `json:"openHolds"`
	WaitingOn  []string `json:"waitingOn"`
	Overdue    bool     `json:"overdue"`
}

// RollupUsage is time and materials totalled by code and review status.
type RollupUsage struct {
	Code     string  `json:"code"`
	Kind     string  `json:"kind"`
	Unit     string  `json:"unit"`
	Status   string  `json:"status"`
	Quantity float64 `json:"quantity"`
	Entries  int     `json:"entries"`
}

// Rollup is GET /jobs/{id}/rollup.
type Rollup struct {
	JobID    string         `json:"jobId"`
	Number   string         `json:"number"`
	Title    string         `json:"title"`
	Stage    string         `json:"stage"`
	Children RollupChildren `json:"children"`
	Items    []RollupItem   `json:"items"`
	Usage    []RollupUsage  `json:"usage"`
}

// BuildRollup is the project view over a parent job: progress of its children by category, department and type,
// which children are blocked and why, and pending/approved time and materials. Contractors see only their org's
// children.
func BuildRollup(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal) (*Rollup, error) {
	parent, err := jobs.FetchJob(ctx, q, jobID, p)
	if err != nil {
		return nil, err
	}
	rows, err := q.Query(ctx,
		`SELECT j.id, j.number, j.title, j.job_type, j.stage, j.stage_category, j.department, j.sla_due_at, j.assigned_org_id,
            (SELECT count(*)::int FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL) AS open_holds,
            (SELECT array_agg(b.number ORDER BY b.number) FROM job_dependencies d JOIN jobs b ON b.id = d.depends_on_id
              WHERE d.job_id = j.id AND b.stage_category <> 'done') AS waiting_on
     FROM jobs j WHERE j.parent_id = $1 AND ($2::text IS NULL OR j.assigned_org_id = $2) ORDER BY j.number`,
		jobID, p.OrgScope())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var counts CategoryCounts
	byDept := newOrdered[CategoryCounts]()
	byType := newOrdered[TypeCounts]()
	items := []RollupItem{}
	var ids []string
	now := time.Now()
	for rows.Next() {
		var it RollupItem
		var slaDue *time.Time
		var assignedOrg *string
		var waiting []string
		if err := rows.Scan(&it.ID, &it.Number, &it.Title, &it.JobType, &it.Stage, &it.Category, &it.Department, &slaDue, &assignedOrg, &it.OpenHolds, &waiting); err != nil {
			return nil, err
		}
		counts.add(it.Category)
		dept := "none"
		if it.Department != nil {
			dept = *it.Department
		}
		byDept.at(dept).add(it.Category)
		t := byType.at(it.JobType)
		t.Total++
		if it.Category == "done" {
			t.Done++
		}
		it.WaitingOn = waiting
		if it.WaitingOn == nil {
			it.WaitingOn = []string{}
		}
		it.Overdue = slaDue != nil && slaDue.Before(now) && (it.Category == "open" || it.Category == "active")
		items = append(items, it)
		ids = append(ids, it.ID)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	countable := len(items) - counts.Cancelled
	percent := 0
	if countable > 0 {
		percent = int(math.Round(float64(counts.Done) / float64(countable) * 100))
	}
	urows, err := q.Query(ctx,
		`SELECT code, kind, unit, status, sum(quantity)::text AS quantity, count(*)::int AS entries
     FROM usage_entries WHERE job_id = ANY($1) AND status IN ('submitted', 'approved')
     GROUP BY code, kind, unit, status ORDER BY code, status`,
		append([]string{jobID}, ids...))
	if err != nil {
		return nil, err
	}
	defer urows.Close()
	usage := []RollupUsage{}
	for urows.Next() {
		var u RollupUsage
		var qty string
		if err := urows.Scan(&u.Code, &u.Kind, &u.Unit, &u.Status, &qty, &u.Entries); err != nil {
			return nil, err
		}
		u.Quantity, _ = strconv.ParseFloat(qty, 64)
		usage = append(usage, u)
	}
	if err := urows.Err(); err != nil {
		return nil, err
	}
	return &Rollup{
		JobID: parent.ID, Number: parent.Number, Title: parent.Title, Stage: parent.Stage,
		Children: RollupChildren{Total: len(items), CategoryCounts: counts, PercentComplete: percent, ByDepartment: byDept, ByJobType: byType},
		Items:    items, Usage: usage,
	}, nil
}

// Register mounts the projects routes (src/projects/routes.ts).
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	svcCtx := func(r *http.Request) jobs.Ctx {
		return jobs.Ctx{DB: pool, Principal: httpx.PrincipalOf(r), RequestID: httpx.RequestID(r)}
	}

	rt.Get("/jobs/{id}/dependencies", func(w http.ResponseWriter, r *http.Request) error {
		d, err := ListDependencies(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, d)
	}, "jobs:read")

	// The TS route sets `req.body ??= {}`, so a PUT with no body at all is accepted.
	rt.Handle(httpx.Route{Method: http.MethodPut, Path: "/jobs/{id}/dependencies/{dependsOnId}", Scopes: []string{"jobs:write"}, OptionalBody: true, Handler: func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			Note *string `json:"note"`
		}
		if httpx.InputOf(r).BodyPresent {
			if err := httpx.Bind(r, &body); err != nil {
				return err
			}
		}
		created, d, err := AddDependency(r.Context(), svcCtx(r), r.PathValue("id"), r.PathValue("dependsOnId"), body.Note)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return httpx.JSON(w, status, d)
	}})

	rt.Delete("/jobs/{id}/dependencies/{dependsOnId}", func(w http.ResponseWriter, r *http.Request) error {
		if err := RemoveDependency(r.Context(), svcCtx(r), r.PathValue("id"), r.PathValue("dependsOnId")); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, "jobs:write")

	rt.Get("/jobs/{id}/rollup", func(w http.ResponseWriter, r *http.Request) error {
		ru, err := BuildRollup(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, ru)
	}, "jobs:read")
}
