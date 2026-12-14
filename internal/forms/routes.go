package forms

import (
	"net/http"
	"strconv"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// Register mounts the forms routes (src/forms/routes.ts).
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	const (
		read   = "jobs:read"
		write  = "jobs:write"
		config = "admin:config"
	)
	svcCtx := func(r *http.Request) jobs.Ctx {
		return jobs.Ctx{DB: pool, Principal: httpx.PrincipalOf(r), RequestID: httpx.RequestID(r)}
	}
	type templates struct {
		Items []TemplateView `json:"items"`
	}

	rt.Get("/form-templates", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			JobType        *string `json:"jobType"`
			IncludeRetired *bool   `json:"includeRetired"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		include := q.IncludeRetired != nil && *q.IncludeRetired
		if include && !httpx.PrincipalOf(r).HasScope("admin:config") {
			return httpx.Forbidden("includeRetired needs the admin:config scope")
		}
		rows, err := LatestTemplates(r.Context(), pool, q.JobType, include)
		if err != nil {
			return err
		}
		out := templates{Items: make([]TemplateView, len(rows))}
		for i, t := range rows {
			out.Items[i] = ViewOfTemplate(t)
		}
		return httpx.JSON(w, http.StatusOK, out)
	}, read)

	rt.Get("/form-templates/{key}/versions/{version}", func(w http.ResponseWriter, r *http.Request) error {
		v, _ := strconv.Atoi(r.PathValue("version"))
		t, err := GetTemplate(r.Context(), pool, r.PathValue("key"), &v)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, ViewOfTemplate(t))
	}, read)

	rt.Post("/form-templates", func(w http.ResponseWriter, r *http.Request) error {
		var in TemplateInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		t, err := PublishTemplate(r.Context(), svcCtx(r), in)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusCreated, ViewOfTemplate(t))
	}, config)

	rt.Patch("/form-templates/{key}", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			Active bool `json:"active"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		if err := SetTemplateActive(r.Context(), pool, r.PathValue("key"), body.Active); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, config)

	rt.Post("/jobs/{id}/forms", func(w http.ResponseWriter, r *http.Request) error {
		var in SubmitInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		sub, created, err := SubmitForm(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return httpx.JSON(w, status, ViewOfSubmission(sub))
	}, write)

	rt.Get("/jobs/{id}/forms", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			TemplateKey *string `json:"templateKey"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		rows, err := ListSubmissions(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r), q.TemplateKey)
		if err != nil {
			return err
		}
		items := make([]SubmissionView, len(rows))
		for i, s := range rows {
			items[i] = ViewOfSubmission(s)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []SubmissionView `json:"items"`
		}{items})
	}, read)

	rt.Get("/form-submissions/{id}", func(w http.ResponseWriter, r *http.Request) error {
		s, err := GetSubmission(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, ViewOfSubmission(s))
	}, read)
}
