package webhooks

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/transforms"
)

// SendRendered delivers a transform's output: a signed JSON POST to an http(s) URL. The error is only for failures
// on our side; a receiver's failure is in the result.
func SendRendered(ctx context.Context, url, secret, webhookID string, r *transforms.Rendered, timeout time.Duration) (PostResult, error) {
	b, err := transforms.Marshal(r.Body)
	if err != nil {
		return PostResult{}, err
	}
	contentType := "application/json"
	headers := map[string]string{}
	for k, v := range r.Headers {
		if http.CanonicalHeaderKey(k) == "Content-Type" {
			contentType = v
			continue
		}
		headers[k] = v
	}
	return PostSignedWith(ctx, url, secret, webhookID, string(b), contentType, headers, timeout), nil
}

// CheckTransformConfig validates a template's config when the transform is the template, so a broken template is
// refused when it is saved rather than failing every delivery.
func CheckTransformConfig(transform *string, cfg json.RawMessage) error {
	if transform == nil || *transform != transforms.TemplateKey {
		return nil
	}
	m := map[string]any{}
	if len(cfg) > 0 {
		if err := json.Unmarshal(cfg, &m); err != nil || m == nil {
			return httpx.BadRequest("invalid_template", "transformConfig must be an object")
		}
	}
	if err := transforms.CheckTemplateConfig(m); err != nil {
		return httpx.BadRequest("invalid_template", err.Error())
	}
	return nil
}

// sampleEvent finds the newest event a subscription with these event types would get (job events first, so the
// preview has a job to show). With none yet, it makes one up from the newest job: it is never stored or sent.
func sampleEvent(ctx context.Context, q db.Querier, types []string, target *string) (events.Row, bool, error) {
	rows, err := q.Query(ctx, "SELECT "+events.Columns+" FROM events WHERE type <> $1 ORDER BY (job_id IS NULL), seq DESC LIMIT 500", TestEvent)
	if err != nil {
		return events.Row{}, false, err
	}
	defer rows.Close()
	for rows.Next() {
		e, err := events.Scan(rows)
		if err != nil {
			return events.Row{}, false, err
		}
		if len(types) == 0 || events.TypeMatches(types, e.Type) {
			return e, false, nil
		}
	}
	if err := rows.Err(); err != nil {
		return events.Row{}, false, err
	}
	rows.Close()
	typ := "job.updated"
	for _, t := range types {
		if t != "*" && !(len(t) > 2 && t[len(t)-2:] == ".*") {
			typ = t
			break
		}
	}
	e := events.Row{ID: "evt_preview", Type: typ, Actor: json.RawMessage(`{"clientId":"preview","name":"Fieldline","role":"admin"}`), OccurredAt: time.Now()}
	var jobID string
	if err := q.QueryRow(ctx, "SELECT id FROM jobs ORDER BY created_at DESC LIMIT 1").Scan(&jobID); err == nil {
		e.JobID, e.Subject = &jobID, &jobID
	} else if !db.IsNoRows(err) {
		return events.Row{}, false, err
	}
	data := map[string]any{}
	if typ == "job.notified" || typ == "job.sent" {
		data["message"] = "Sample message from a workflow step"
		if target != nil {
			data["target"] = *target
		}
	}
	e.Data, _ = json.Marshal(data)
	return e, true, nil
}

type previewView struct {
	EventID     string            `json:"eventId"`
	EventType   string            `json:"eventType"`
	Sample      bool              `json:"sample"`
	Skipped     bool              `json:"skipped"`
	ContentType string            `json:"contentType"`
	Headers     map[string]string `json:"headers"`
	Payload     string            `json:"payload"`
	Subject     *string           `json:"subject"`
	Error       *string           `json:"error"`
}

func registerOutbound(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	transforms.SetBaseURL(a.Config.Storage.PublicURL)

	// Setting up webhooks and action targets (admin:config) both use presets and previews.
	canSetUp := func(r *http.Request) error {
		p := httpx.PrincipalOf(r)
		if p.Role == "contractor" {
			return httpx.Forbidden("contractors cannot subscribe to webhooks; use GET /events")
		}
		if !p.HasScope("webhooks:manage") && !p.HasScope("admin:config") {
			return httpx.Forbidden("missing scope: webhooks:manage or admin:config")
		}
		return nil
	}

	rt.Handle(httpx.Route{Method: http.MethodGet, Path: "/webhooks/presets", Auth: true, Handler: func(w http.ResponseWriter, r *http.Request) error {
		if err := canSetUp(r); err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": transforms.Presets()})
	}})

	rt.Handle(httpx.Route{Method: http.MethodPost, Path: "/webhooks/preview", Auth: true, Handler: func(w http.ResponseWriter, r *http.Request) error {
		if err := canSetUp(r); err != nil {
			return err
		}
		var in struct {
			URL             string          `json:"url"`
			EventTypes      []string        `json:"eventTypes"`
			TargetKey       *string         `json:"targetKey"`
			Transform       *string         `json:"transform"`
			TransformConfig json.RawMessage `json:"transformConfig"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		if err := CheckTransform(in.Transform); err != nil {
			return err
		}
		if err := CheckTransformConfig(in.Transform, in.TransformConfig); err != nil {
			return err
		}
		types := in.EventTypes
		if in.TargetKey != nil && len(types) == 0 {
			types = []string{"job.notified", "job.sent"}
		}
		e, sample, err := sampleEvent(r.Context(), pool, types, in.TargetKey)
		if err != nil {
			return err
		}
		cfg := map[string]any{}
		_ = json.Unmarshal(in.TransformConfig, &cfg)
		if cfg == nil {
			cfg = map[string]any{}
		}
		out := previewView{EventID: e.ID, EventType: e.Type, Sample: sample, Headers: map[string]string{}}
		if in.Transform == nil || *in.Transform == "" {
			out.ContentType = "application/cloudevents+json"
			if out.Payload, err = CloudEventJSON(e); err != nil {
				return err
			}
			return httpx.JSON(w, http.StatusOK, out)
		}
		rendered, err := transforms.Render(r.Context(), pool, *in.Transform, e, cfg)
		if err != nil {
			m := "transform failed: " + err.Error()
			out.Error = &m
			return httpx.JSON(w, http.StatusOK, out)
		}
		if rendered == nil {
			out.Skipped = true
			return httpx.JSON(w, http.StatusOK, out)
		}
		out.ContentType = "application/json"
		for k, v := range rendered.Headers {
			if http.CanonicalHeaderKey(k) == "Content-Type" {
				out.ContentType = v
			} else {
				out.Headers[k] = v
			}
		}
		b, err := transforms.Marshal(rendered.Body)
		if err != nil {
			return fmt.Errorf("preview: %w", err)
		}
		out.Payload = string(b)
		return httpx.JSON(w, http.StatusOK, out)
	}})
}
