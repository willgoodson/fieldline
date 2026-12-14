package storage

import (
	"encoding/json"
	"log/slog"
	"net/http"

	"github.com/willgoodson/fieldline/internal/httpx"
)

// Register mounts the file storage settings API (admin:config) and the server's own upload and download endpoints.
func Register(rt *httpx.Router, m *Manager, log *slog.Logger) {
	const admin = "admin:config"
	m.Mount(rt, log)

	rt.Get("/admin/storage", func(w http.ResponseWriter, r *http.Request) error {
		return httpx.JSON(w, http.StatusOK, m.View(r.Context()))
	}, admin)

	rt.Put("/admin/storage", func(w http.ResponseWriter, r *http.Request) error {
		var patch map[string]json.RawMessage
		if err := httpx.Bind(r, &patch); err != nil {
			return err
		}
		p := httpx.PrincipalOf(r)
		v, err := m.Update(r.Context(), patch, p.Name)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, v)
	}, admin)

	rt.Post("/admin/storage/test", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			Backend string          `json:"backend"`
			Config  json.RawMessage `json:"config"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		res, err := m.Test(r.Context(), in.Backend, in.Config)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, admin)
}
