// Package actions is action targets (src/actions): the places workflow `send` and `notify` actions deliver to, set
// up once by an admin (billing, the 811 center, an SMS gateway) and named by key in workflows. Each is a webhook
// subscription with a key, so it gets the same signing, retries and delivery history as any webhook.
package actions

import (
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/transforms"
	"github.com/willgoodson/fieldline/internal/webhooks"
)

type targetView struct {
	Key             string          `json:"key"`
	Name            string          `json:"name"`
	URL             string          `json:"url"`
	Transform       *string         `json:"transform"`
	TransformConfig json.RawMessage `json:"transformConfig"`
	Active          bool            `json:"active"`
	SubscriptionID  string          `json:"subscriptionId"`
	CreatedAt       string          `json:"createdAt"`
}

func viewOf(s *webhooks.SubscriptionRow) targetView {
	cfg := s.TransformConfig
	if len(cfg) == 0 {
		cfg = json.RawMessage("{}")
	}
	key := ""
	if s.TargetKey != nil {
		key = *s.TargetKey
	}
	return targetView{Key: key, Name: s.Name, URL: s.URL, Transform: s.Transform, TransformConfig: cfg, Active: s.Active,
		SubscriptionID: s.ID, CreatedAt: httpx.ISOTime(s.CreatedAt)}
}

type putResult struct {
	Target targetView `json:"target"`
	Secret *string    `json:"secret"`
}

// Register mounts /action-targets. (GET /me/notifications and POST /me/notifications/read, which are in this TypeScript
// file, are served by the comments package.)
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	const config = "admin:config" // URLs and transform settings are internal setup, not for contractors or techs

	rt.Get("/action-targets", func(w http.ResponseWriter, r *http.Request) error {
		rows, err := pool.Query(r.Context(), "SELECT "+webhooks.SubscriptionColumns+" FROM webhook_subscriptions WHERE target_key IS NOT NULL ORDER BY target_key")
		if err != nil {
			return err
		}
		defer rows.Close()
		items := []targetView{}
		for rows.Next() {
			s, err := webhooks.ScanSubscription(rows)
			if err != nil {
				return err
			}
			items = append(items, viewOf(s))
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": items})
	}, config)

	rt.Put("/action-targets/{key}", func(w http.ResponseWriter, r *http.Request) error {
		var b struct {
			Name            string          `json:"name"`
			URL             string          `json:"url"`
			Transform       *string         `json:"transform"`
			TransformConfig json.RawMessage `json:"transformConfig"`
			Active          *bool           `json:"active"`
		}
		if err := httpx.Bind(r, &b); err != nil {
			return err
		}
		if b.Transform != nil && *b.Transform != "" && transforms.Get(*b.Transform) == nil {
			return httpx.BadRequest("unknown_transform", fmt.Sprintf("unknown transform '%s'; known: %s", *b.Transform, transforms.KnownList()))
		}
		if err := webhooks.CheckDestination(b.URL, b.Transform); err != nil {
			return err
		}
		if err := webhooks.CheckTransformConfig(b.Transform, b.TransformConfig); err != nil {
			return err
		}
		key := r.PathValue("key")
		ctx := r.Context()
		var transform *string
		if b.Transform != nil && *b.Transform != "" {
			transform = b.Transform
		}
		_, hasTransform := httpx.BodyMap(r)["transform"]
		_, err := webhooks.ScanSubscription(pool.QueryRow(ctx, "SELECT "+webhooks.SubscriptionColumns+" FROM webhook_subscriptions WHERE target_key = $1", key))
		if err == nil {
			var cfg any
			if len(b.TransformConfig) > 0 {
				cfg = string(b.TransformConfig)
			}
			s, err := webhooks.ScanSubscription(pool.QueryRow(ctx,
				`UPDATE webhook_subscriptions SET name = $2, url = $3, transform = CASE WHEN $4 THEN $5 ELSE transform END,
                transform_config = COALESCE($6::jsonb, transform_config), active = COALESCE($7, active)
         WHERE target_key = $1 RETURNING `+webhooks.SubscriptionColumns,
				key, b.Name, b.URL, hasTransform, transform, cfg, b.Active))
			if err != nil {
				return err
			}
			return httpx.JSON(w, http.StatusOK, putResult{viewOf(s), nil})
		}
		if !db.IsNoRows(err) {
			return err
		}
		secret := webhooks.NewSecret()
		cfg := "{}"
		if len(b.TransformConfig) > 0 {
			cfg = string(b.TransformConfig)
		}
		active := true
		if b.Active != nil {
			active = *b.Active
		}
		s, err := webhooks.ScanSubscription(pool.QueryRow(ctx,
			`INSERT INTO webhook_subscriptions (id, name, url, secret, event_types, owner_client, transform, transform_config, target_key, active)
       VALUES ($1, $2, $3, $4, '{}', $5, $6, $7, $8, $9) RETURNING `+webhooks.SubscriptionColumns,
			ids.New("whk"), b.Name, b.URL, secret, httpx.PrincipalOf(r).ClientID, transform, cfg, key, active))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusCreated, putResult{viewOf(s), &secret})
	}, config)

	rt.Delete("/action-targets/{key}", func(w http.ResponseWriter, r *http.Request) error {
		tag, err := pool.Exec(r.Context(), "DELETE FROM webhook_subscriptions WHERE target_key = $1", r.PathValue("key"))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpx.NotFound("Action target")
		}
		return httpx.NoContent(w)
	}, config)
}
