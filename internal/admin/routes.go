// Package admin serves the organization (/departments, /orgs) and configuration (/job-types, /workflows) routes
// from src/admin/routes.ts. The /clients and /scopes routes from that file live in internal/auth.
package admin

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/workflow"
)

type departmentView struct {
	Key  string `json:"key"`
	Name string `json:"name"`
}

type orgView struct {
	ID   string `json:"id"`
	Key  string `json:"key"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

func isForeignKey(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "23503"
}

// Register mounts /departments, /orgs, /job-types and /workflows.
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	const (
		config     = "admin:config"
		readConfig = "jobs:read"
	)

	// --- Departments & orgs -----------------------------------------------------

	rt.Get("/departments", func(w http.ResponseWriter, r *http.Request) error {
		rows, err := pool.Query(r.Context(), "SELECT key, name FROM departments ORDER BY key")
		if err != nil {
			return err
		}
		defer rows.Close()
		items := []departmentView{}
		for rows.Next() {
			var d departmentView
			if err := rows.Scan(&d.Key, &d.Name); err != nil {
				return err
			}
			items = append(items, d)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []departmentView `json:"items"`
		}{Items: items})
	}, readConfig)

	rt.Post("/departments", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			Key  string `json:"key"`
			Name string `json:"name"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		var d departmentView
		err := pool.QueryRow(r.Context(),
			"INSERT INTO departments (key, name) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key, name",
			body.Key, body.Name).Scan(&d.Key, &d.Name)
		if err != nil {
			if db.IsNoRows(err) {
				return httpx.Conflict("already_exists", fmt.Sprintf("department '%s' already exists", body.Key))
			}
			return err
		}
		return httpx.JSON(w, http.StatusCreated, d)
	}, config)

	rt.Patch("/departments/{key}", func(w http.ResponseWriter, r *http.Request) error {
		key := r.PathValue("key")
		var body struct {
			Name string `json:"name"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		var d departmentView
		err := pool.QueryRow(r.Context(), "UPDATE departments SET name = $2 WHERE key = $1 RETURNING key, name", key, body.Name).Scan(&d.Key, &d.Name)
		if err != nil {
			if db.IsNoRows(err) {
				return httpx.NotFound(fmt.Sprintf("Department '%s'", key))
			}
			return err
		}
		return httpx.JSON(w, http.StatusOK, d)
	}, config)

	rt.Delete("/departments/{key}", func(w http.ResponseWriter, r *http.Request) error {
		key := r.PathValue("key")
		exists, err := db.Exists(r.Context(), pool, "SELECT 1 FROM departments WHERE key = $1", key)
		if err != nil {
			return err
		}
		if !exists {
			return httpx.NotFound(fmt.Sprintf("Department '%s'", key))
		}
		var crews, people, jobCount int
		var wfs []string
		err = pool.QueryRow(r.Context(),
			`SELECT (SELECT count(*)::int FROM crews WHERE department = $1) AS crews,
              (SELECT count(*)::int FROM api_clients WHERE $1 = ANY(departments)) AS people,
              (SELECT count(*)::int FROM jobs WHERE department = $1) AS jobs,
              COALESCE((SELECT array_agg(DISTINCT key ORDER BY key) FROM workflows
                        WHERE status <> 'retired' AND (
                          jsonb_path_exists(definition, '$.**.department ? (@ == $k)', jsonb_build_object('k', $1::text))
                          OR jsonb_path_exists(definition, '$.**.ownerDepartment ? (@ == $k)', jsonb_build_object('k', $1::text))
                          OR jsonb_path_exists(definition, '$.**.departments[*] ? (@ == $k)', jsonb_build_object('k', $1::text)))), '{}') AS workflows`,
			key).Scan(&crews, &people, &jobCount, &wfs)
		if err != nil {
			return err
		}
		if wfs == nil {
			wfs = []string{}
		}
		var parts []string
		if len(wfs) > 0 {
			parts = append(parts, fmt.Sprintf("workflow(s) %s", strings.Join(wfs, ", ")))
		}
		if crews > 0 {
			parts = append(parts, fmt.Sprintf("%d crew(s)", crews))
		}
		if people > 0 {
			parts = append(parts, fmt.Sprintf("%d person/people", people))
		}
		if jobCount > 0 {
			parts = append(parts, fmt.Sprintf("%d job(s)", jobCount))
		}
		if len(parts) > 0 {
			return httpx.Conflict("department_in_use",
				fmt.Sprintf("'%s' is still used by %s. Move them to another department first.", key, strings.Join(parts, ", ")),
				map[string]any{"crews": crews, "people": people, "jobs": jobCount, "workflows": wfs})
		}
		if _, err := pool.Exec(r.Context(), "DELETE FROM departments WHERE key = $1", key); err != nil {
			if isForeignKey(err) {
				return httpx.Conflict("department_in_use", fmt.Sprintf("'%s' is still referenced (tasks, holds or history). It has to stay.", key))
			}
			return err
		}
		return httpx.NoContent(w)
	}, config)

	rt.Get("/orgs", func(w http.ResponseWriter, r *http.Request) error {
		rows, err := pool.Query(r.Context(), "SELECT id, key, name, kind FROM orgs ORDER BY key")
		if err != nil {
			return err
		}
		defer rows.Close()
		items := []orgView{}
		for rows.Next() {
			var o orgView
			if err := rows.Scan(&o.ID, &o.Key, &o.Name, &o.Kind); err != nil {
				return err
			}
			items = append(items, o)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []orgView `json:"items"`
		}{Items: items})
	}, readConfig)

	rt.Post("/orgs", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			Key  string `json:"key"`
			Name string `json:"name"`
			Kind string `json:"kind"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		var o orgView
		err := pool.QueryRow(r.Context(),
			"INSERT INTO orgs (id, key, name, kind) VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING RETURNING id, key, name, kind",
			ids.New("org"), body.Key, body.Name, body.Kind).Scan(&o.ID, &o.Key, &o.Name, &o.Kind)
		if err != nil {
			if db.IsNoRows(err) {
				return httpx.Conflict("already_exists", fmt.Sprintf("organization '%s' already exists", body.Key))
			}
			return err
		}
		return httpx.JSON(w, http.StatusCreated, o)
	}, config)

	rt.Patch("/orgs/{id}", func(w http.ResponseWriter, r *http.Request) error {
		id := r.PathValue("id")
		var body struct {
			Name string `json:"name"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		var o orgView
		err := pool.QueryRow(r.Context(), "UPDATE orgs SET name = $2 WHERE id = $1 RETURNING id, key, name, kind", id, body.Name).Scan(&o.ID, &o.Key, &o.Name, &o.Kind)
		if err != nil {
			if db.IsNoRows(err) {
				return httpx.NotFound("Organization")
			}
			return err
		}
		return httpx.JSON(w, http.StatusOK, o)
	}, config)

	rt.Delete("/orgs/{id}", func(w http.ResponseWriter, r *http.Request) error {
		id := r.PathValue("id")
		exists, err := db.Exists(r.Context(), pool, "SELECT 1 FROM orgs WHERE id = $1", id)
		if err != nil {
			return err
		}
		if !exists {
			return httpx.NotFound("Organization")
		}
		var people, crews, jobCount int
		err = pool.QueryRow(r.Context(),
			`SELECT (SELECT count(*)::int FROM api_clients WHERE org_id = $1) AS people,
              (SELECT count(*)::int FROM crews WHERE org_id = $1) AS crews,
              (SELECT count(*)::int FROM jobs WHERE assigned_org_id = $1) AS jobs`, id).Scan(&people, &crews, &jobCount)
		if err != nil {
			return err
		}
		var parts []string
		if people > 0 {
			parts = append(parts, fmt.Sprintf("%d person/people", people))
		}
		if crews > 0 {
			parts = append(parts, fmt.Sprintf("%d crew(s)", crews))
		}
		if jobCount > 0 {
			parts = append(parts, fmt.Sprintf("%d job(s)", jobCount))
		}
		if len(parts) > 0 {
			return httpx.Conflict("org_in_use",
				fmt.Sprintf("This organization still has %s. Deactivate its people instead.", strings.Join(parts, ", ")),
				map[string]any{"people": people, "crews": crews, "jobs": jobCount})
		}
		if _, err := pool.Exec(r.Context(), "DELETE FROM orgs WHERE id = $1", id); err != nil {
			if isForeignKey(err) {
				return httpx.Conflict("org_in_use", "This organization is still referenced (time & materials or history). It has to stay.")
			}
			return err
		}
		return httpx.NoContent(w)
	}, config)

	// --- Job types --------------------------------------------------------------

	rt.Get("/job-types", func(w http.ResponseWriter, r *http.Request) error {
		rows, err := jobs.ListJobTypes(r.Context(), pool)
		if err != nil {
			return err
		}
		items := make([]jobs.JobTypeView, len(rows))
		for i, t := range rows {
			items[i] = jobs.ViewOfJobType(t)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []jobs.JobTypeView `json:"items"`
		}{Items: items})
	}, readConfig)

	rt.Get("/job-types/{key}", func(w http.ResponseWriter, r *http.Request) error {
		t, err := jobs.GetJobType(r.Context(), pool, r.PathValue("key"))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, jobs.ViewOfJobType(t))
	}, readConfig)

	rt.Post("/job-types", func(w http.ResponseWriter, r *http.Request) error {
		var in jobs.JobTypeInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		t, err := jobs.CreateJobType(r.Context(), pool, in)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusCreated, jobs.ViewOfJobType(t))
	}, config)

	rt.Patch("/job-types/{key}", func(w http.ResponseWriter, r *http.Request) error {
		var p jobs.JobTypePatch
		if err := httpx.Bind(r, &p); err != nil {
			return err
		}
		t, err := jobs.UpdateJobType(r.Context(), pool, r.PathValue("key"), p)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, jobs.ViewOfJobType(t))
	}, config)

	rt.Delete("/job-types/{key}", func(w http.ResponseWriter, r *http.Request) error {
		if err := jobs.DeleteJobType(r.Context(), pool, r.PathValue("key")); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, config)

	// --- Workflows --------------------------------------------------------------

	rt.Get("/workflows", func(w http.ResponseWriter, r *http.Request) error {
		items, err := workflow.List(r.Context(), pool)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []workflow.ListEntry `json:"items"`
		}{Items: items})
	}, readConfig)

	rt.Get("/workflows/{key}/versions/{version}", func(w http.ResponseWriter, r *http.Request) error {
		ver, err := strconv.Atoi(r.PathValue("version"))
		if err != nil {
			return httpx.NotFound("Workflow version")
		}
		row, err := workflow.GetVersion(r.Context(), pool, r.PathValue("key"), ver)
		if err != nil {
			return err
		}
		if row == nil {
			return httpx.NotFound("Workflow version")
		}
		return httpx.JSON(w, http.StatusOK, workflow.ViewOf(row))
	}, readConfig)

	rt.Get("/workflows/{key}/draft", func(w http.ResponseWriter, r *http.Request) error {
		row, err := workflow.Draft(r.Context(), pool, r.PathValue("key"))
		if err != nil {
			return err
		}
		if row == nil {
			return httpx.NotFound("Draft")
		}
		return httpx.JSON(w, http.StatusOK, workflow.ViewOf(row))
	}, config)

	rt.Put("/workflows/{key}/draft", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			Name       string          `json:"name"`
			Definition json.RawMessage `json:"definition"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		row, err := db.InTx(r.Context(), pool, func(tx pgx.Tx) (*workflow.Row, error) {
			return workflow.SaveDraft(r.Context(), tx, r.PathValue("key"), body.Name, body.Definition)
		})
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, workflow.ViewOf(row))
	}, config)

	rt.Delete("/workflows/{key}/draft", func(w http.ResponseWriter, r *http.Request) error {
		err := db.WithTx(r.Context(), pool, func(tx pgx.Tx) error {
			return workflow.DiscardDraft(r.Context(), tx, r.PathValue("key"))
		})
		if err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, config)

	rt.Get("/workflows/{key}/jobs", func(w http.ResponseWriter, r *http.Request) error {
		items, err := workflow.JobsByVersion(r.Context(), pool, r.PathValue("key"))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []workflow.VersionUse `json:"items"`
		}{Items: items})
	}, readConfig)

	rt.Post("/workflows/{key}/migrations", func(w http.ResponseWriter, r *http.Request) error {
		var req jobs.MigrationRequest
		if err := httpx.Bind(r, &req); err != nil {
			return err
		}
		req.StageOrder = jobs.StageMapOrder(httpx.InputOf(r).RawBody)
		res, err := jobs.MigrateJobs(r.Context(), pool, r.PathValue("key"), req, httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, config)

	rt.Post("/workflows/{key}/draft/publish", func(w http.ResponseWriter, r *http.Request) error {
		row, err := db.InTx(r.Context(), pool, func(tx pgx.Tx) (*workflow.Row, error) {
			return workflow.PublishDraft(r.Context(), tx, r.PathValue("key"), httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
		})
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, workflow.ViewOf(row))
	}, config)

	rt.Post("/workflows/{key}/retire", func(w http.ResponseWriter, r *http.Request) error {
		res, err := db.InTx(r.Context(), pool, func(tx pgx.Tx) (*workflow.RetireResult, error) {
			return workflow.Retire(r.Context(), tx, r.PathValue("key"), httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
		})
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, config)

	rt.Post("/workflows/{key}/restore", func(w http.ResponseWriter, r *http.Request) error {
		res, err := db.InTx(r.Context(), pool, func(tx pgx.Tx) (*workflow.RestoreResult, error) {
			return workflow.Restore(r.Context(), tx, r.PathValue("key"), httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
		})
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, config)

	rt.Delete("/workflows/{key}", func(w http.ResponseWriter, r *http.Request) error {
		err := db.WithTx(r.Context(), pool, func(tx pgx.Tx) error {
			return workflow.Delete(r.Context(), tx, r.PathValue("key"), httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
		})
		if err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, config)

	rt.Post("/workflows/validate", func(w http.ResponseWriter, r *http.Request) error {
		body := httpx.BodyMap(r)
		depts, err := workflow.KnownDepartments(r.Context(), pool)
		if err != nil {
			return err
		}
		types, err := workflow.KnownJobTypes(r.Context(), pool)
		if err != nil {
			return err
		}
		problems := workflow.ValidateDefinition(body["definition"], depts, types)
		if problems == nil {
			problems = []workflow.Problem{}
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Valid    bool               `json:"valid"`
			Problems []workflow.Problem `json:"problems"`
		}{Valid: len(problems) == 0, Problems: problems})
	}, config)
}
