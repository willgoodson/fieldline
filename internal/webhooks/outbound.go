package webhooks

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/email"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/transforms"
)

// SendRendered delivers a transform's output: a signed POST to an http(s) URL, as JSON, form fields or text, with
// the destination's credential (auth, may be nil) in its headers. The error is only for failures on our side (a body
// that cannot be encoded); a receiver's failure is in the result.
func SendRendered(ctx context.Context, url, secret, webhookID string, r *transforms.Rendered, auth *Auth, timeout time.Duration) (PostResult, error) {
	b, contentType, err := transforms.Encode(r)
	if err != nil {
		return PostResult{}, err
	}
	headers := map[string]string{}
	for k, v := range r.Headers {
		if http.CanonicalHeaderKey(k) == "Content-Type" {
			contentType = v
			continue
		}
		headers[k] = v
	}
	// The credential wins over a template header of the same name.
	for k, v := range auth.Headers() {
		for h := range headers {
			if strings.EqualFold(h, k) {
				delete(headers, h)
			}
		}
		headers[k] = v
	}
	return PostSignedWith(ctx, url, secret, webhookID, string(b), contentType, headers, timeout), nil
}

// renderBoth renders a template twice from one context: with the credential, to send, and with it masked, to show.
func renderBoth(ctx context.Context, q db.Querier, e events.Row, config map[string]any, auth *Auth) (send, show *transforms.Rendered, err error) {
	vars := transforms.Context(ctx, q, e, config)
	vars["secret"] = auth.Secret()
	if send, err = transforms.RenderTemplate(config, vars); err != nil {
		return nil, nil, err
	}
	if auth == nil {
		return send, send, nil
	}
	vars["secret"] = MaskedSecret(auth)
	show, err = transforms.RenderTemplate(config, vars)
	return send, show, err
}

// renderEmail renders an event for a mailto: subscription: its template, or the default subject and text.
func renderEmail(ctx context.Context, q db.Querier, transform *string, e events.Row, config map[string]any) (*transforms.Rendered, error) {
	if transform != nil && *transform != "" && *transform != transforms.TemplateKey {
		return nil, fmt.Errorf("email needs the template.v1 transform or none, not %s", *transform)
	}
	return transforms.RenderTemplate(config, transforms.Context(ctx, q, e, config))
}

// SendEmail delivers an event to a mailto: subscription through the SMTP server set up in /ops/. A sent email is
// recorded with status 250 (SMTP's OK); a failure is an error message, retried like an HTTP failure.
func SendEmail(ctx context.Context, q db.Querier, url string, transform *string, e events.Row, config map[string]any, timeout time.Duration) (PostResult, *transforms.Rendered) {
	fail := func(m string) PostResult { return PostResult{Error: &m} }
	to, err := email.ParseRecipients(url)
	if err != nil {
		return fail(err.Error()), nil
	}
	r, err := renderEmail(ctx, q, transform, e, config)
	if err != nil {
		return fail("transform failed: " + err.Error()), nil
	}
	s, err := email.Load(ctx, q)
	if err != nil {
		return fail(err.Error()), r
	}
	if err := email.Send(ctx, s, email.Message{To: to, Subject: r.Subject, Text: r.Text, ID: e.ID}, timeout); err != nil {
		return fail(err.Error()), r
	}
	ok := 250
	return PostResult{Status: &ok}, r
}

// CheckDestination validates a URL with the transform it is used with: an http(s) URL, or a mailto: list of
// addresses with the template transform or none.
func CheckDestination(raw string, transform *string) error {
	if email.IsMailto(raw) {
		if _, err := email.ParseRecipients(raw); err != nil {
			return httpx.BadRequest("invalid_url", err.Error())
		}
		if transform != nil && *transform != "" && *transform != transforms.TemplateKey {
			return httpx.BadRequest("invalid_transform", "email (mailto:) takes the template.v1 transform or none")
		}
		return nil
	}
	return CheckURL(raw)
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
			Auth            *AuthView       `json:"auth"`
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
		if email.IsMailto(in.URL) {
			r, err := renderEmail(r.Context(), pool, in.Transform, e, cfg)
			if err != nil {
				m := "transform failed: " + err.Error()
				out.Error = &m
				return httpx.JSON(w, http.StatusOK, out)
			}
			out.ContentType, out.Payload, out.Subject = "text/plain; charset=utf-8", r.Text, &r.Subject
			return httpx.JSON(w, http.StatusOK, out)
		}
		// The credential's header is shown masked: a preview never holds a secret.
		for k, v := range MaskedHeaders(in.Auth) {
			out.Headers[k] = v
		}
		if in.Transform == nil || *in.Transform == "" {
			out.ContentType = "application/cloudevents+json"
			if out.Payload, err = CloudEventJSON(e); err != nil {
				return err
			}
			return httpx.JSON(w, http.StatusOK, out)
		}
		masked := ""
		if in.Auth != nil {
			masked = Mask
			if in.Auth.Last4 != nil {
				masked = "••••" + *in.Auth.Last4
			}
		}
		rendered, err := transforms.Render(r.Context(), pool, *in.Transform, e, cfg, masked)
		if err != nil {
			m := "transform failed: " + err.Error()
			out.Error = &m
			return httpx.JSON(w, http.StatusOK, out)
		}
		if rendered == nil {
			out.Skipped = true
			return httpx.JSON(w, http.StatusOK, out)
		}
		b, contentType, err := transforms.Encode(rendered)
		if err != nil {
			m := "transform failed: " + err.Error()
			out.Error = &m
			return httpx.JSON(w, http.StatusOK, out)
		}
		out.ContentType = contentType
		for k, v := range rendered.Headers {
			if http.CanonicalHeaderKey(k) == "Content-Type" {
				out.ContentType = v
			} else if _, set := out.Headers[k]; !set {
				out.Headers[k] = v
			}
		}
		out.Payload = string(b)
		return httpx.JSON(w, http.StatusOK, out)
	}})
}
