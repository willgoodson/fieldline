package integrations

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// Register mounts /integrations.
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	sealKey := SealKey(a.Config.TokenSecret)
	inKey := InboundKey(a.Config.TokenSecret)
	SealPlainInboundSecrets(context.Background(), pool, inKey, a.Log)
	const manage = "integrations:manage"

	// The signature covers the exact bytes sent, so the body is kept raw. No bearer token.
	rt.Handle(httpx.Route{Method: http.MethodPost, Path: "/integrations/{key}/inbound", Raw: true, Handler: func(w http.ResponseWriter, r *http.Request) error {
		out, err := Receive(r.Context(), pool, inKey, r.PathValue("key"),
			r.Header.Get("webhook-id"), r.Header.Get("webhook-timestamp"), r.Header.Get("webhook-signature"),
			string(httpx.InputOf(r).RawBody), httpx.RequestID(r))
		if err != nil {
			return err
		}
		if out.Message.Status == "failed" {
			code, msg := "message_failed", "unknown error"
			var e struct {
				Code    any `json:"code"`
				Message any `json:"message"`
			}
			if jsonUnmarshal(out.Message.Error, &e) {
				if e.Code != nil {
					code = jsString(e.Code)
				}
				if e.Message != nil {
					msg = jsString(e.Message)
				}
			}
			return httpx.Unprocessable(code, "message not applied: "+msg, map[string]any{"messageId": out.Message.ID})
		}
		return httpx.JSON(w, http.StatusOK, out)
	}})

	rt.Get("/integrations/adapters", func(w http.ResponseWriter, r *http.Request) error {
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": Catalog()})
	}, manage)

	rt.Get("/integrations/presets", func(w http.ResponseWriter, r *http.Request) error {
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": PresetCatalog()})
	}, manage)

	rt.Get("/integrations/operations", func(w http.ResponseWriter, r *http.Request) error {
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": Operations(), "fieldTypes": fieldTypes})
	}, manage)

	rt.Post("/integrations/{key}/dry-run", func(w http.ResponseWriter, r *http.Request) error {
		var in DryRunInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		out, err := DryRun(r.Context(), pool, r.PathValue("key"), in, httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}, manage)

	rt.Get("/integrations", func(w http.ResponseWriter, r *http.Request) error {
		items, err := List(r.Context(), pool)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": items})
	}, manage)

	rt.Put("/integrations/{key}", func(w http.ResponseWriter, r *http.Request) error {
		var in PutInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		out, err := Put(r.Context(), pool, sealKey, inKey, r.PathValue("key"), in)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if out.Created {
			status = http.StatusCreated
		}
		return httpx.JSON(w, status, out)
	}, manage)

	rt.Delete("/integrations/{key}", func(w http.ResponseWriter, r *http.Request) error {
		if err := Delete(r.Context(), pool, r.PathValue("key")); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, manage)

	rt.Post("/integrations/{key}/rotate-secret", func(w http.ResponseWriter, r *http.Request) error {
		secret, err := RotateSecret(r.Context(), pool, inKey, r.PathValue("key"))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"inboundSecret": secret})
	}, manage)

	// Pull mode: check the URL now, or fetch it once and show what the items would do (nothing saved).
	rt.Post("/integrations/{key}/poll-now", func(w http.ResponseWriter, r *http.Request) error {
		out, err := PollNow(r.Context(), pool, sealKey, r.PathValue("key"), httpx.RequestID(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}, manage)

	rt.Post("/integrations/{key}/poll-preview", func(w http.ResponseWriter, r *http.Request) error {
		var in PollPreviewInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		out, err := Preview(r.Context(), pool, sealKey, r.PathValue("key"), in, httpx.PrincipalOf(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}, manage)

	rt.Get("/integrations/{key}/messages", func(w http.ResponseWriter, r *http.Request) error {
		var f MessageFilter
		if err := httpx.BindQuery(r, &f); err != nil {
			return err
		}
		out, err := Messages(r.Context(), pool, r.PathValue("key"), f)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, out)
	}, manage)

	rt.Post("/integrations/{key}/messages/{id}/replay", func(w http.ResponseWriter, r *http.Request) error {
		m, err := Replay(r.Context(), pool, r.PathValue("key"), r.PathValue("id"), httpx.RequestID(r))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, m)
	}, manage)
}

func jsonUnmarshal(b []byte, v any) bool { return len(b) > 0 && json.Unmarshal(b, v) == nil }

// jsString is JavaScript's String(v) for JSON values.
func jsString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		b, _ := json.Marshal(x)
		return string(b)
	case bool:
		if x {
			return "true"
		}
		return "false"
	case nil:
		return "null"
	}
	return "[object Object]"
}
