package usage

import (
	"net/http"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// Register mounts the time & materials routes (src/usage/routes.ts).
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
	entry := func(w http.ResponseWriter, status int, u *Row) error {
		httpx.SetETag(w, u.Version)
		return httpx.JSON(w, status, ViewOf(u))
	}

	rt.Get("/usage-codes", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			Kind   *string `json:"kind"`
			Active *bool   `json:"active"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		rows, err := ListCodes(r.Context(), pool, q.Kind, q.Active)
		if err != nil {
			return err
		}
		items := make([]CodeView, len(rows))
		for i, c := range rows {
			items[i] = ViewOfCode(c)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []CodeView `json:"items"`
		}{items})
	}, read)

	rt.Put("/usage-codes/{code}", func(w http.ResponseWriter, r *http.Request) error {
		var in CodeInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		c, created, err := UpsertCode(r.Context(), pool, r.PathValue("code"), in)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return httpx.JSON(w, status, ViewOfCode(c))
	}, config)

	rt.Delete("/usage-codes/{code}", func(w http.ResponseWriter, r *http.Request) error {
		if err := DeleteCode(r.Context(), pool, r.PathValue("code")); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, config)

	rt.Post("/jobs/{id}/usage", func(w http.ResponseWriter, r *http.Request) error {
		var in RecordInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		u, created, err := RecordUsage(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return entry(w, status, u)
	}, write)

	rt.Get("/jobs/{id}/usage", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			IncludeDeleted *bool `json:"includeDeleted"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		rows, err := ListJob(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r), q.IncludeDeleted != nil && *q.IncludeDeleted)
		if err != nil {
			return err
		}
		items := make([]View, len(rows))
		for i, u := range rows {
			items[i] = ViewOf(u)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []View `json:"items"`
		}{items})
	}, read)

	rt.Get("/usage", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			Status      *string `json:"status"`
			OrgID       *string `json:"orgId"`
			JobID       *string `json:"jobId"`
			Code        *string `json:"code"`
			Kind        *string `json:"kind"`
			From        *string `json:"from"`
			To          *string `json:"to"`
			Cursor      *string `json:"cursor"`
			Limit       *int    `json:"limit"`
			SubmittedBy *string `json:"submittedBy"`
			Order       *string `json:"order"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		res, err := List(r.Context(), pool, httpx.PrincipalOf(r), Query{q.Status, q.OrgID, q.JobID, q.Code, q.Kind, q.From, q.To, q.Cursor, q.Limit, q.SubmittedBy, q.Order})
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, read)

	// Registered after the static /usage/review so it keeps priority (static segments win anyway).
	rt.Get("/usage/{id}", func(w http.ResponseWriter, r *http.Request) error {
		u, err := Get(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return entry(w, http.StatusOK, u)
	}, read)

	rt.Patch("/usage/{id}", func(w http.ResponseWriter, r *http.Request) error {
		expected, err := httpx.IfMatch(r)
		if err != nil {
			return err
		}
		if expected == nil {
			return httpx.PreconditionRequired("PATCH requires an If-Match header with the entry ETag")
		}
		var in UpdateInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		u, err := UpdateUsage(r.Context(), svcCtx(r), r.PathValue("id"), in, expected)
		if err != nil {
			return err
		}
		return entry(w, http.StatusOK, u)
	}, write)

	rt.Delete("/usage/{id}", func(w http.ResponseWriter, r *http.Request) error {
		if err := DeleteUsage(r.Context(), svcCtx(r), r.PathValue("id")); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, write)

	rt.Post("/usage/{id}/review", func(w http.ResponseWriter, r *http.Request) error {
		expected, err := httpx.IfMatch(r)
		if err != nil {
			return err
		}
		var in ReviewInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		u, err := ReviewUsage(r.Context(), svcCtx(r), r.PathValue("id"), in, expected)
		if err != nil {
			return err
		}
		return entry(w, http.StatusOK, u)
	}, write)

	rt.Post("/usage/review", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			ReviewInput
			IDs []string `json:"ids"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		results, err := ReviewMany(r.Context(), svcCtx(r), in.IDs, in.ReviewInput)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Results []ReviewResult `json:"results"`
		}{results})
	}, write)
}
