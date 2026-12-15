package jobs

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/sla"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// JobDetailView is GET /jobs/{id} with optional tasks, holds and transitions.
// Pointer slices keep empty arrays (`[]`) when included while omitting the key when not requested.
type JobDetailView struct {
	JobView
	Tasks       *[]TaskView                      `json:"tasks,omitempty"`
	Holds       *[]HoldView                      `json:"holds,omitempty"`
	Transitions *[]workflow.TransitionEvaluation `json:"transitions,omitempty"`
}

// Register mounts the /jobs and /tasks HTTP routes (src/jobs/routes.ts), plus GET /jobs/{id}/stage-history
// (defined in src/sla/routes.ts in TS, placed here so sla does not import jobs).
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	svcCtx := func(r *http.Request) Ctx {
		return Ctx{DB: pool, Principal: httpx.PrincipalOf(r), RequestID: httpx.RequestID(r)}
	}
	sendJob := func(w http.ResponseWriter, job *Row, status int) error {
		httpx.SetETag(w, job.Version)
		return httpx.JSON(w, status, View(job))
	}

	const (
		read       = "jobs:read"
		write      = "jobs:write"
		transition = "jobs:transition"
	)

	rt.Post("/jobs", func(w http.ResponseWriter, r *http.Request) error {
		var in CreateInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		job, err := CreateJob(r.Context(), svcCtx(r), in)
		if err != nil {
			return err
		}
		w.Header().Set("Location", "/jobs/"+job.ID)
		return sendJob(w, job, http.StatusCreated)
	}, write)

	rt.Get("/jobs", func(w http.ResponseWriter, r *http.Request) error {
		var f Filters
		if err := httpx.BindQuery(r, &f); err != nil {
			return err
		}
		res, err := List(r.Context(), pool, f, httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, read)

	rt.Get("/jobs/{id}", func(w http.ResponseWriter, r *http.Request) error {
		p := httpx.PrincipalOf(r)
		job, err := FetchJob(r.Context(), pool, r.PathValue("id"), p)
		if err != nil {
			return err
		}
		var q struct {
			Include string `json:"include"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		inc := map[string]bool{}
		for _, s := range strings.Split(q.Include, ",") {
			if s = strings.TrimSpace(s); s != "" {
				inc[s] = true
			}
		}
		body := JobDetailView{JobView: View(job)}
		if inc["tasks"] {
			rows, err := ListTasks(r.Context(), pool, job.ID)
			if err != nil {
				return err
			}
			views := make([]TaskView, len(rows))
			for i, t := range rows {
				views[i] = ViewOfTask(t)
			}
			body.Tasks = &views
		}
		if inc["holds"] {
			rows, err := ListHolds(r.Context(), pool, job.ID, false)
			if err != nil {
				return err
			}
			views := make([]HoldView, len(rows))
			for i, h := range rows {
				views[i] = ViewOfHold(h)
			}
			body.Holds = &views
		}
		if inc["transitions"] {
			wf, err := workflow.GetByID(r.Context(), pool, job.WorkflowID)
			if err != nil {
				return err
			}
			def, err := wf.Def()
			if err != nil {
				return err
			}
			gc, err := GuardContext(r.Context(), pool, job, p, job.CustomDataMap(), nil)
			if err != nil {
				return err
			}
			ts, err := workflow.AvailableTransitions(def, gc)
			if err != nil {
				return err
			}
			body.Transitions = &ts
		}
		httpx.SetETag(w, job.Version)
		return httpx.JSON(w, http.StatusOK, body)
	}, read)

	rt.Patch("/jobs/{id}", func(w http.ResponseWriter, r *http.Request) error {
		expected, err := httpx.IfMatch(r)
		if err != nil {
			return err
		}
		if expected == nil {
			return httpx.PreconditionRequired("PATCH requires an If-Match header with the job ETag")
		}
		job, err := UpdateJob(r.Context(), svcCtx(r), r.PathValue("id"), bodyPatch(r), expected)
		if err != nil {
			return err
		}
		return sendJob(w, job, http.StatusOK)
	}, write)

	rt.Put("/jobs/by-external-ref/{system}/{externalId}", func(w http.ResponseWriter, r *http.Request) error {
		expected, err := httpx.IfMatch(r)
		if err != nil {
			return err
		}
		var in CreateInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		res, err := UpsertByExternalRef(r.Context(), svcCtx(r), r.PathValue("system"), r.PathValue("externalId"), in, bodyPatch(r), expected)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if res.Created {
			w.Header().Set("Location", "/jobs/"+res.Job.ID)
			status = http.StatusCreated
		}
		return sendJob(w, res.Job, status)
	}, write)

	rt.Post("/jobs/import", func(w http.ResponseWriter, r *http.Request) error {
		var in ImportInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		out, err := ImportJobs(r.Context(), svcCtx(r), in)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}, write)

	rt.Post("/jobs/{id}/external-refs", func(w http.ResponseWriter, r *http.Request) error {
		var in ExternalRefInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		job, err := LinkExternalRef(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		return sendJob(w, job, http.StatusOK)
	}, write)

	rt.Delete("/jobs/{id}/external-refs/{system}/{externalId}", func(w http.ResponseWriter, r *http.Request) error {
		job, err := UnlinkExternalRef(r.Context(), svcCtx(r), r.PathValue("id"), r.PathValue("system"), r.PathValue("externalId"))
		if err != nil {
			return err
		}
		return sendJob(w, job, http.StatusOK)
	}, write)

	// --- Workflow transitions & history ----------------------------------------

	rt.Get("/jobs/{id}/transitions", func(w http.ResponseWriter, r *http.Request) error {
		res, err := DescribeTransitions(r.Context(), svcCtx(r), r.PathValue("id"))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, read)

	rt.Post("/jobs/{id}/transitions", func(w http.ResponseWriter, r *http.Request) error {
		expected, err := httpx.IfMatch(r)
		if err != nil {
			return err
		}
		var in TransitionInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		job, err := TransitionJob(r.Context(), svcCtx(r), r.PathValue("id"), in, expected)
		if err != nil {
			return err
		}
		return sendJob(w, job, http.StatusOK)
	}, transition)

	rt.Get("/jobs/{id}/history", func(w http.ResponseWriter, r *http.Request) error {
		id := r.PathValue("id")
		if _, err := FetchJob(r.Context(), pool, id, httpx.PrincipalOf(r)); err != nil {
			return err
		}
		var q struct {
			After *int64 `json:"after"`
			Limit *int   `json:"limit"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		var after int64
		if q.After != nil {
			after = *q.After
		}
		limit := 100
		if q.Limit != nil {
			limit = *q.Limit
		}
		rows, err := events.List(r.Context(), pool, events.Query{After: after, Limit: limit, JobID: id})
		if err != nil {
			return err
		}
		out := make([]events.CloudEvent, len(rows))
		for i, e := range rows {
			out[i] = events.ToCloudEvent(e)
		}
		var next *int64
		if len(rows) == limit && len(rows) > 0 {
			seq := rows[len(rows)-1].Seq
			next = &seq
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Events     []events.CloudEvent `json:"events"`
			NextCursor *int64              `json:"nextCursor"`
		}{Events: out, NextCursor: next})
	}, read)

	rt.Get("/jobs/{id}/stage-history", func(w http.ResponseWriter, r *http.Request) error {
		id := r.PathValue("id")
		if _, err := FetchJob(r.Context(), pool, id, httpx.PrincipalOf(r)); err != nil {
			return err
		}
		items, err := sla.StageHistory(r.Context(), pool, id)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []sla.StageStintView `json:"items"`
		}{Items: items})
	}, read)

	// --- Tasks ------------------------------------------------------------------

	rt.Get("/jobs/{id}/tasks", func(w http.ResponseWriter, r *http.Request) error {
		id := r.PathValue("id")
		if _, err := FetchJob(r.Context(), pool, id, httpx.PrincipalOf(r)); err != nil {
			return err
		}
		rows, err := ListTasks(r.Context(), pool, id)
		if err != nil {
			return err
		}
		views := make([]TaskView, len(rows))
		for i, t := range rows {
			views[i] = ViewOfTask(t)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []TaskView `json:"items"`
		}{Items: views})
	}, read)

	rt.Post("/jobs/{id}/tasks", func(w http.ResponseWriter, r *http.Request) error {
		var in CreateTaskInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		task, err := CreateTask(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		httpx.SetETag(w, task.Version)
		return httpx.JSON(w, http.StatusCreated, ViewOfTask(task))
	}, write)

	rt.Get("/tasks/{id}", func(w http.ResponseWriter, r *http.Request) error {
		task, err := GetTask(r.Context(), svcCtx(r), r.PathValue("id"))
		if err != nil {
			return err
		}
		httpx.SetETag(w, task.Version)
		return httpx.JSON(w, http.StatusOK, ViewOfTask(task))
	}, read)

	rt.Patch("/tasks/{id}", func(w http.ResponseWriter, r *http.Request) error {
		expected, err := httpx.IfMatch(r)
		if err != nil {
			return err
		}
		if expected == nil {
			return httpx.PreconditionRequired("PATCH requires an If-Match header with the task ETag")
		}
		patch := httpx.BodyMap(r)
		if patch == nil {
			patch = map[string]any{}
		}
		task, err := UpdateTask(r.Context(), svcCtx(r), r.PathValue("id"), patch, expected)
		if err != nil {
			return err
		}
		httpx.SetETag(w, task.Version)
		return httpx.JSON(w, http.StatusOK, ViewOfTask(task))
	}, write)

	// --- Holds ------------------------------------------------------------------

	rt.Get("/jobs/{id}/holds", func(w http.ResponseWriter, r *http.Request) error {
		id := r.PathValue("id")
		if _, err := FetchJob(r.Context(), pool, id, httpx.PrincipalOf(r)); err != nil {
			return err
		}
		var q struct {
			Open *bool `json:"open"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		rows, err := ListHolds(r.Context(), pool, id, q.Open != nil && *q.Open)
		if err != nil {
			return err
		}
		views := make([]HoldView, len(rows))
		for i, h := range rows {
			views[i] = ViewOfHold(h)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []HoldView `json:"items"`
		}{Items: views})
	}, read)

	rt.Post("/jobs/{id}/holds", func(w http.ResponseWriter, r *http.Request) error {
		var in AddHoldInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		hold, err := AddHold(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusCreated, ViewOfHold(hold))
	}, write)

	rt.Post("/jobs/{id}/holds/clear", func(w http.ResponseWriter, r *http.Request) error {
		var in ClearHoldsInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		cleared, err := ClearHolds(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		views := make([]HoldView, len(cleared))
		for i, h := range cleared {
			views[i] = ViewOfHold(h)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Cleared []HoldView `json:"cleared"`
		}{Cleared: views})
	}, write)
}

// bodyPatch builds a Patch preserving the top-level JSON key order from the request body.
func bodyPatch(r *http.Request) Patch {
	fields := httpx.BodyMap(r)
	if fields == nil {
		fields = map[string]any{}
	}
	var order []string
	seen := map[string]bool{}
	dec := json.NewDecoder(bytes.NewReader(httpx.InputOf(r).RawBody))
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
			k, _ := kt.(string)
			if _, ok := fields[k]; ok && !seen[k] {
				seen[k] = true
				order = append(order, k)
			}
		}
	}
	for k := range fields {
		if !seen[k] {
			order = append(order, k)
		}
	}
	return Patch{Fields: fields, Order: order}
}
