package attachments

import (
	"context"
	"net/http"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/storage"
)

// Register mounts the attachments routes (src/attachments/routes.ts).
func Register(rt *httpx.Router, a *app.App) {
	storage.Register(rt, a.Storage, a.Log)
	pool := a.Pool
	a.Storage.AllowUpload = func(ctx context.Context, key string) error {
		ok, err := db.Exists(ctx, pool, "SELECT 1 FROM attachments WHERE storage_key = $1 AND status = 'pending'", key)
		if err != nil {
			return err
		}
		if !ok {
			return httpx.Conflict("upload_closed", "this upload is already finished or was removed")
		}
		return nil
	}
	const (
		read  = "jobs:read"
		write = "jobs:write"
	)
	svcCtx := func(r *http.Request) jobs.Ctx {
		return jobs.Ctx{DB: pool, Principal: httpx.PrincipalOf(r), RequestID: httpx.RequestID(r)}
	}

	rt.Post("/jobs/{id}/attachments", func(w http.ResponseWriter, r *http.Request) error {
		var in NewInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		att, up, err := StartUpload(r.Context(), svcCtx(r), a.Storage, r.PathValue("id"), in)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusCreated, struct {
			Attachment View   `json:"attachment"`
			Upload     Upload `json:"upload"`
		}{ViewOf(att), *up})
	}, write)

	rt.Post("/attachments/{id}/complete", func(w http.ResponseWriter, r *http.Request) error {
		att, err := CompleteUpload(r.Context(), svcCtx(r), a.Storage, r.PathValue("id"))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, ViewOf(att))
	}, write)

	rt.Get("/jobs/{id}/attachments", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			Kind           *string `json:"kind"`
			Tag            *string `json:"tag"`
			IncludePending *bool   `json:"includePending"`
			IncludeDeleted *bool   `json:"includeDeleted"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		rows, err := List(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r), Filter{Kind: q.Kind, Tag: q.Tag,
			IncludePending: q.IncludePending != nil && *q.IncludePending, IncludeDeleted: q.IncludeDeleted != nil && *q.IncludeDeleted})
		if err != nil {
			return err
		}
		items := make([]View, len(rows))
		for i, x := range rows {
			items[i] = ViewOf(x)
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items []View `json:"items"`
		}{items})
	}, read)

	rt.Get("/attachments/{id}", func(w http.ResponseWriter, r *http.Request) error {
		att, err := Get(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		var url *string
		if att.Status == "stored" {
			u, err := DownloadURL(r.Context(), a.Storage, att)
			if err != nil {
				return err
			}
			url = &u
		}
		return httpx.JSON(w, http.StatusOK, struct {
			View
			DownloadURL *string `json:"downloadUrl"`
		}{ViewOf(att), url})
	}, read)

	rt.Get("/attachments/{id}/download", func(w http.ResponseWriter, r *http.Request) error {
		att, err := Get(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		if att.Status != "stored" {
			return httpx.Conflict("not_stored", "attachment is "+att.Status)
		}
		u, err := DownloadURL(r.Context(), a.Storage, att)
		if err != nil {
			return err
		}
		httpx.Redirect(u).ServeHTTP(w, r)
		return nil
	}, read)

	rt.Delete("/attachments/{id}", func(w http.ResponseWriter, r *http.Request) error {
		if err := Delete(r.Context(), svcCtx(r), r.PathValue("id")); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, write)
}
