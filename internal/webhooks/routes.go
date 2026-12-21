package webhooks

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/email"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/netguard"
	"github.com/willgoodson/fieldline/internal/transforms"
)

// SubscriptionRow is a webhook_subscriptions row.
type SubscriptionRow struct {
	ID              string
	Name            string
	URL             string
	Secret          string
	EventTypes      []string
	Active          bool
	OwnerClient     string
	Transform       *string
	TransformConfig json.RawMessage
	TargetKey       *string
	CreatedAt       time.Time
	AuthView        *AuthView // what may be shown of the credential (nil: none)
	AuthSealed      *string   // the credential, sealed; open it with OpenAuth
}

// SubscriptionColumns is the column list ScanSubscription reads.
const SubscriptionColumns = "id, name, url, secret, event_types, active, owner_client, transform, transform_config, target_key, created_at, auth, auth_sealed"

// ScanSubscription reads one row of SubscriptionColumns.
func ScanSubscription(row pgx.Row) (*SubscriptionRow, error) {
	var s SubscriptionRow
	var view []byte
	if err := row.Scan(&s.ID, &s.Name, &s.URL, &s.Secret, &s.EventTypes, &s.Active, &s.OwnerClient, &s.Transform, &s.TransformConfig, &s.TargetKey, &s.CreatedAt, &view, &s.AuthSealed); err != nil {
		return nil, err
	}
	if len(view) > 0 {
		s.AuthView = &AuthView{}
		if err := json.Unmarshal(view, s.AuthView); err != nil {
			return nil, err
		}
	}
	if s.EventTypes == nil {
		s.EventTypes = []string{}
	}
	return &s, nil
}

// SubscriptionView is the API shape (the TypeBox Subscription schema).
type SubscriptionView struct {
	ID              string          `json:"id"`
	Name            string          `json:"name"`
	URL             string          `json:"url"`
	EventTypes      []string        `json:"eventTypes"`
	Active          bool            `json:"active"`
	OwnerClient     string          `json:"ownerClient"`
	Transform       *string         `json:"transform"`
	TransformConfig json.RawMessage `json:"transformConfig"`
	TargetKey       *string         `json:"targetKey"`
	Auth            *AuthView       `json:"auth"`
	CreatedAt       string          `json:"createdAt"`
}

// ViewOf renders a subscription.
func ViewOf(s *SubscriptionRow) SubscriptionView {
	cfg := s.TransformConfig
	if len(cfg) == 0 {
		cfg = json.RawMessage("{}")
	}
	return SubscriptionView{ID: s.ID, Name: s.Name, URL: s.URL, EventTypes: s.EventTypes, Active: s.Active, OwnerClient: s.OwnerClient,
		Transform: s.Transform, TransformConfig: cfg, TargetKey: s.TargetKey, Auth: s.AuthView, CreatedAt: httpx.ISOTime(s.CreatedAt)}
}

type createdView struct {
	SubscriptionView
	Secret string `json:"secret"`
}

type deliveryView struct {
	ID             string  `json:"id"`
	SubscriptionID string  `json:"subscriptionId"`
	EventSeq       int64   `json:"eventSeq"`
	EventType      string  `json:"eventType"`
	Status         string  `json:"status"`
	Attempts       int     `json:"attempts"`
	NextAttemptAt  string  `json:"nextAttemptAt"`
	LastStatusCode *int    `json:"lastStatusCode"`
	LastError      *string `json:"lastError"`
	CreatedAt      string  `json:"createdAt"`
	DeliveredAt    *string `json:"deliveredAt"`
}

// CheckTransform rejects an unknown transform key.
func CheckTransform(t *string) error {
	if t != nil && *t != "" && transforms.Get(*t) == nil {
		return httpx.BadRequest("unknown_transform", fmt.Sprintf("unknown transform '%s'; known: %s", *t, transforms.KnownList()))
	}
	return nil
}

// CheckURL requires an absolute http(s) URL, and refuses (422) an IP literal the outbound policy never sends to.
// Host names are not resolved here: deliveries are checked again on every connection.
func CheckURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || ((u.Scheme == "http" || u.Scheme == "https") && u.Host == "") {
		return httpx.BadRequest("invalid_url", "url must be an absolute http(s) URL")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return httpx.BadRequest("invalid_url", "url must be http or https")
	}
	if err := netguard.CheckLiteral(u.Hostname()); err != nil {
		return httpx.Unprocessable("blocked_url", err.Error())
	}
	return nil
}

func nilIfEmpty(s *string) *string {
	if s == nil || *s == "" {
		return nil
	}
	return s
}

// Register mounts /webhooks.
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	const manage = "webhooks:manage"
	ConfigureAuth(a.Config.TokenSecret)
	MovePlainAuthHeaders(context.Background(), pool, a.Log)
	SealPlainSigningSecrets(context.Background(), pool, a.Log)
	registerOutbound(rt, a)

	// Event filtering by org is not applied to webhooks, so contractors use the scoped change feed instead.
	notContractor := func(r *http.Request) error {
		if httpx.PrincipalOf(r).Role == "contractor" {
			return httpx.Forbidden("contractors cannot subscribe to webhooks; use GET /events")
		}
		return nil
	}
	// owned loads a subscription the caller owns (admins see all).
	owned := func(ctx context.Context, p *httpx.Principal, id string) (*SubscriptionRow, error) {
		s, err := ScanSubscription(pool.QueryRow(ctx, "SELECT "+SubscriptionColumns+" FROM webhook_subscriptions WHERE id = $1", id))
		if err != nil {
			if db.IsNoRows(err) {
				return nil, httpx.NotFound("Webhook subscription")
			}
			return nil, err
		}
		if p.Role != "admin" && s.OwnerClient != p.ClientID {
			return nil, httpx.NotFound("Webhook subscription")
		}
		return s, nil
	}
	cfgJSON := func(b json.RawMessage) string {
		if len(b) == 0 {
			return "{}"
		}
		return string(b)
	}

	rt.Post("/webhooks", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		var in struct {
			Name            string          `json:"name"`
			URL             string          `json:"url"`
			EventTypes      []string        `json:"eventTypes"`
			Transform       *string         `json:"transform"`
			TransformConfig json.RawMessage `json:"transformConfig"`
			Auth            json.RawMessage `json:"auth"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		if err := CheckTransform(in.Transform); err != nil {
			return err
		}
		if err := CheckDestination(in.URL, in.Transform); err != nil {
			return err
		}
		if err := CheckTransformConfig(in.Transform, in.TransformConfig); err != nil {
			return err
		}
		auth, err := ReadAuthChange(httpx.BodyMap(r), in.URL)
		if err != nil {
			return err
		}
		authView, authSealed, err := auth.Columns()
		if err != nil {
			return err
		}
		secret := NewSecret()
		sealedSecret, err := SealSigningSecret(secret)
		if err != nil {
			return err
		}
		s, err := ScanSubscription(pool.QueryRow(r.Context(),
			`INSERT INTO webhook_subscriptions (id, name, url, secret, event_types, owner_client, transform, transform_config, auth, auth_sealed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING `+SubscriptionColumns,
			ids.New("whk"), in.Name, in.URL, sealedSecret, in.EventTypes, httpx.PrincipalOf(r).ClientID, nilIfEmpty(in.Transform), cfgJSON(in.TransformConfig), authView, authSealed))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusCreated, createdView{ViewOf(s), secret})
	}, manage)

	rt.Get("/webhooks/transforms", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		type item struct {
			Key         string   `json:"key"`
			Name        string   `json:"name"`
			Description string   `json:"description"`
			EventTypes  []string `json:"eventTypes"`
		}
		items := []item{}
		for _, t := range transforms.All() {
			items = append(items, item{t.Key, t.Name, t.Description, t.EventTypes})
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": items})
	}, manage)

	rt.Get("/webhooks", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		p := httpx.PrincipalOf(r)
		rows, err := pool.Query(r.Context(),
			`SELECT `+SubscriptionColumns+` FROM webhook_subscriptions WHERE ($1 OR owner_client = $2) ORDER BY target_key NULLS FIRST, created_at`,
			p.Role == "admin", p.ClientID)
		if err != nil {
			return err
		}
		defer rows.Close()
		items := []SubscriptionView{}
		for rows.Next() {
			s, err := ScanSubscription(rows)
			if err != nil {
				return err
			}
			items = append(items, ViewOf(s))
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": items})
	}, manage)

	rt.Patch("/webhooks/{id}", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		id := r.PathValue("id")
		cur, err := owned(r.Context(), httpx.PrincipalOf(r), id)
		if err != nil {
			return err
		}
		var in struct {
			Name            *string         `json:"name"`
			URL             *string         `json:"url"`
			EventTypes      []string        `json:"eventTypes"`
			Active          *bool           `json:"active"`
			Transform       *string         `json:"transform"`
			TransformConfig json.RawMessage `json:"transformConfig"`
			Auth            json.RawMessage `json:"auth"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		body := httpx.BodyMap(r)
		if err := CheckTransform(in.Transform); err != nil {
			return err
		}
		_, hasTransform := body["transform"]
		effective, effectiveCfg := cur.Transform, cur.TransformConfig
		if hasTransform {
			effective = in.Transform
		}
		effectiveURL := cur.URL
		if in.URL != nil && *in.URL != "" {
			effectiveURL = *in.URL
		}
		if err := CheckDestination(effectiveURL, effective); err != nil {
			return err
		}
		if in.TransformConfig != nil {
			effectiveCfg = in.TransformConfig
		}
		if err := CheckTransformConfig(effective, effectiveCfg); err != nil {
			return err
		}
		auth, err := ReadAuthChange(body, effectiveURL)
		if err != nil {
			return err
		}
		if !auth.Set && cur.AuthSealed != nil && strings.HasPrefix(strings.ToLower(effectiveURL), "mailto:") {
			return httpx.BadRequest("invalid_auth", "email (mailto:) destinations take no credentials: remove them with auth: null")
		}
		authView, authSealed, err := auth.Columns()
		if err != nil {
			return err
		}
		var cfg any
		if in.TransformConfig != nil {
			cfg = string(in.TransformConfig)
		}
		s, err := ScanSubscription(pool.QueryRow(r.Context(),
			`UPDATE webhook_subscriptions SET name = COALESCE($2, name), url = COALESCE($3, url),
              event_types = COALESCE($4, event_types), active = COALESCE($5, active),
              transform = CASE WHEN $6 THEN $7 ELSE transform END, transform_config = COALESCE($8::jsonb, transform_config),
              auth = CASE WHEN $9 THEN $10::jsonb ELSE auth END, auth_sealed = CASE WHEN $9 THEN $11 ELSE auth_sealed END
       WHERE id = $1 RETURNING `+SubscriptionColumns,
			id, in.Name, nilIfEmpty(in.URL), in.EventTypes, in.Active, hasTransform, nilIfEmpty(in.Transform), cfg, auth.Set, authView, authSealed))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, ViewOf(s))
	}, manage)

	rt.Delete("/webhooks/{id}", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		id := r.PathValue("id")
		if _, err := owned(r.Context(), httpx.PrincipalOf(r), id); err != nil {
			return err
		}
		if _, err := pool.Exec(r.Context(), "DELETE FROM webhook_subscriptions WHERE id = $1", id); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, manage)

	rt.Get("/webhooks/{id}/deliveries", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		id := r.PathValue("id")
		if _, err := owned(r.Context(), httpx.PrincipalOf(r), id); err != nil {
			return err
		}
		var q struct {
			Status *string `json:"status"`
			Limit  *int    `json:"limit"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		limit := 100
		if q.Limit != nil {
			limit = *q.Limit
		}
		rows, err := pool.Query(r.Context(),
			`SELECT d.id, d.subscription_id, d.event_seq, e.type, d.status, d.attempts, d.next_attempt_at, d.last_status_code, d.last_error, d.created_at, d.delivered_at
       FROM webhook_deliveries d JOIN events e ON e.seq = d.event_seq
       WHERE d.subscription_id = $1 AND ($2::text IS NULL OR d.status = $2)
       ORDER BY d.event_seq DESC LIMIT $3`, id, q.Status, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		items := []deliveryView{}
		for rows.Next() {
			var d deliveryView
			var next, created time.Time
			var delivered *time.Time
			if err := rows.Scan(&d.ID, &d.SubscriptionID, &d.EventSeq, &d.EventType, &d.Status, &d.Attempts, &next, &d.LastStatusCode, &d.LastError, &created, &delivered); err != nil {
				return err
			}
			d.NextAttemptAt, d.CreatedAt, d.DeliveredAt = httpx.ISOTime(next), httpx.ISOTime(created), httpx.ISOTimePtr(delivered)
			items = append(items, d)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": items})
	}, manage)

	rt.Post("/webhooks/{id}/redeliver", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		id := r.PathValue("id")
		if _, err := owned(r.Context(), httpx.PrincipalOf(r), id); err != nil {
			return err
		}
		var in struct {
			DeliveryIDs []string `json:"deliveryIds"`
			AllDead     *bool    `json:"allDead"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		allDead := in.AllDead != nil && *in.AllDead
		if len(in.DeliveryIDs) == 0 && !allDead {
			return httpx.BadRequest("selector_required", "give deliveryIds or allDead: true")
		}
		var sel []string
		if len(in.DeliveryIDs) > 0 {
			sel = in.DeliveryIDs
		}
		tag, err := pool.Exec(r.Context(),
			`UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
       WHERE subscription_id = $1 AND status <> 'pending'
         AND (($2::text[] IS NOT NULL AND id = ANY($2)) OR ($3 AND status = 'dead'))`, id, sel, allDead)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"requeued": tag.RowsAffected()})
	}, manage)

	rt.Post("/webhooks/{id}/test", func(w http.ResponseWriter, r *http.Request) error {
		if err := notContractor(r); err != nil {
			return err
		}
		p := httpx.PrincipalOf(r)
		s, err := owned(r.Context(), p, r.PathValue("id"))
		if err != nil {
			return err
		}
		ev, err := db.InTx(r.Context(), pool, func(tx pgx.Tx) (events.Row, error) {
			return events.Emit(r.Context(), tx, events.New{
				Type: TestEvent, Subject: "webhook:" + s.ID, Actor: p.Actor(), RequestID: httpx.RequestID(r),
				Data: transforms.Obj{{K: "subscriptionId", V: s.ID}, {K: "message", V: "Test event from the Fieldline. No action is needed."}},
			})
		})
		if err != nil {
			return err
		}
		// A template renders the test event, so a chat room shows the real message; built-in transforms skip
		// webhook.test, so their receivers get the CloudEvent.
		auth, err := OpenAuth(s.AuthSealed)
		if err != nil {
			return httpx.BadRequest("invalid_auth", err.Error())
		}
		signing, err := OpenSigningSecret(s.Secret)
		if err != nil {
			return httpx.BadRequest("invalid_secret", err.Error())
		}
		var send, show *transforms.Rendered
		var body string
		var res PostResult
		started := time.Now()
		cfgMap := map[string]any{}
		_ = json.Unmarshal(s.TransformConfig, &cfgMap)
		if cfgMap == nil {
			cfgMap = map[string]any{}
		}
		if email.IsMailto(s.URL) {
			var mail *transforms.Rendered
			res, mail = SendEmail(r.Context(), pool, s.URL, s.Transform, ev, cfgMap, 15*time.Second)
			if mail != nil {
				body = "Subject: " + mail.Subject + "\n\n" + mail.Text
			}
		} else if s.Transform != nil && *s.Transform == transforms.TemplateKey {
			if send, show, err = renderBoth(r.Context(), pool, ev, cfgMap, auth); err != nil {
				return httpx.BadRequest("invalid_template", err.Error())
			}
		}
		if send != nil {
			// What was sent, as the receiver got it, but with the credential masked.
			b, _, err := transforms.Encode(show)
			if err != nil {
				return httpx.BadRequest("invalid_template", err.Error())
			}
			body = string(b)
			if res, err = SendRendered(r.Context(), s.URL, signing, ev.ID, send, auth, 10*time.Second); err != nil {
				return httpx.BadRequest("invalid_template", err.Error())
			}
		} else if !email.IsMailto(s.URL) {
			if body, err = CloudEventJSON(ev); err != nil {
				return err
			}
			res = PostSignedWith(r.Context(), s.URL, signing, ev.ID, body, "application/cloudevents+json", auth.Headers(), 10*time.Second)
		}
		if res.Error != nil {
			m := auth.Scrub(*res.Error)
			res.Error = &m
		}
		latency := int(time.Since(started).Seconds()*1000 + 0.5)
		ok := res.Status != nil && *res.Status >= 200 && *res.Status < 300
		deliveryID := ids.New("dlv")
		var lastError *string
		if !ok {
			m := ""
			if res.Error != nil {
				m = *res.Error
			} else {
				m = fmt.Sprintf("HTTP %d", *res.Status)
			}
			lastError = &m
		}
		stored := lastError
		if stored != nil {
			t := truncate(*stored, 1000)
			stored = &t
		}
		status := "dead"
		if ok {
			status = "delivered"
		}
		if _, err := pool.Exec(r.Context(),
			`INSERT INTO webhook_deliveries (id, subscription_id, event_seq, status, attempts, last_status_code, last_error, delivered_at)
       VALUES ($1, $2, $3, $4, 1, $5, $6, CASE WHEN $7 THEN now() END)`,
			deliveryID, s.ID, ev.Seq, status, res.Status, stored, ok); err != nil {
			return err
		}
		// Fastify serializes optional properties after the required ones, so `error` comes last.
		out := transforms.Obj{{K: "ok", V: ok}, {K: "status", V: res.Status}, {K: "latencyMs", V: latency},
			{K: "eventId", V: ev.ID}, {K: "deliveryId", V: deliveryID}, {K: "payload", V: body}}
		if lastError != nil {
			out = append(out, transforms.KV{K: "error", V: *lastError})
		}
		b, err := transforms.Marshal(out)
		if err != nil {
			return err
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, err = w.Write(b)
		return err
	}, manage)
}
