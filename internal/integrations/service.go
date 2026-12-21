// Package integrations is inbound integrations: a configurable mapping (mapping.go, engine.go) turns an external
// system's signed messages into ordinary job operations, with templates for common systems (presets/), the message
// log, replay, dry runs and the admin routes.
package integrations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/willgoodson/fieldline/internal/auth"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/secrets"
	"github.com/willgoodson/fieldline/internal/webhooks"
)

type integrationRow struct {
	Key           string
	Adapter       string
	Name          string
	ClientID      string
	InboundSecret string
	Config        json.RawMessage
	Active        bool
	CreatedAt     time.Time
	UpdatedAt     time.Time
	// Pull mode (poll.go).
	Mode           string
	Poll           json.RawMessage
	PollAuthSealed *string
	PollNextAt     *time.Time
	PollLeaseUntil *time.Time
	PollLastAt     *time.Time
	PollLastStatus *string
	PollLastError  *string
	PollLastCounts json.RawMessage
	PollFailures   int
}

const integrationColumns = "key, adapter, name, client_id, inbound_secret, config, active, created_at, updated_at, " +
	"mode, poll, poll_auth_sealed, poll_next_at, poll_lease_until, poll_last_at, poll_last_status, poll_last_error, poll_last_counts, poll_failures"

func scanIntegration(row pgx.Row, extra ...any) (*integrationRow, error) {
	var r integrationRow
	if err := row.Scan(append([]any{&r.Key, &r.Adapter, &r.Name, &r.ClientID, &r.InboundSecret, &r.Config, &r.Active, &r.CreatedAt, &r.UpdatedAt,
		&r.Mode, &r.Poll, &r.PollAuthSealed, &r.PollNextAt, &r.PollLeaseUntil, &r.PollLastAt, &r.PollLastStatus, &r.PollLastError, &r.PollLastCounts, &r.PollFailures}, extra...)...); err != nil {
		return nil, err
	}
	return &r, nil
}

type counts struct {
	Processed int `json:"processed"`
	Ignored   int `json:"ignored"`
	Failed    int `json:"failed"`
}

// IntegrationView is the API shape of an integration.
type IntegrationView struct {
	Key           string          `json:"key"`
	Adapter       string          `json:"adapter"`
	Name          string          `json:"name"`
	ClientID      string          `json:"clientId"`
	Config        json.RawMessage `json:"config"`
	Active        bool            `json:"active"`
	InboundURL    string          `json:"inboundUrl"`
	CreatedAt     string          `json:"createdAt"`
	UpdatedAt     string          `json:"updatedAt"`
	Last24h       *counts         `json:"last24h,omitempty"`
	LastMessageAt json.RawMessage `json:"lastMessageAt,omitempty"`
	// Mode is push (receives signed messages) or poll (checks a URL). Poll is the URL check's settings, kept when
	// switched back to push; PollStatus its last and next check, for polling integrations only.
	Mode       string          `json:"mode"`
	Poll       *PollView       `json:"poll"`
	PollStatus *PollStatusView `json:"pollStatus"`
}

func integrationView(r *integrationRow) IntegrationView {
	cfg := r.Config
	if len(cfg) == 0 {
		cfg = json.RawMessage("{}")
	}
	v := IntegrationView{Key: r.Key, Adapter: r.Adapter, Name: r.Name, ClientID: r.ClientID, Config: cfg, Active: r.Active,
		InboundURL: "/integrations/" + r.Key + "/inbound", CreatedAt: httpx.ISOTime(r.CreatedAt), UpdatedAt: httpx.ISOTime(r.UpdatedAt),
		Mode: r.Mode, Poll: pollView(r.pollSettings())}
	if v.Mode == "" {
		v.Mode = ModePush
	}
	if v.Mode == ModePoll {
		v.PollStatus = pollStatusView(r)
	}
	return v
}

type messageRow struct {
	ID          string
	Integration string
	MessageID   string
	Type        *string
	Payload     json.RawMessage
	Status      string
	Attempts    int
	JobID       *string
	Result      json.RawMessage
	Error       json.RawMessage
	ReceivedAt  time.Time
	ProcessedAt time.Time
}

const messageColumns = "id, integration, message_id, type, payload, status, attempts, job_id, result, error, received_at, processed_at"

func scanMessage(row pgx.Row) (*messageRow, error) {
	var m messageRow
	if err := row.Scan(&m.ID, &m.Integration, &m.MessageID, &m.Type, &m.Payload, &m.Status, &m.Attempts, &m.JobID, &m.Result, &m.Error, &m.ReceivedAt, &m.ProcessedAt); err != nil {
		return nil, err
	}
	return &m, nil
}

// MessageView is the API shape of a received message.
type MessageView struct {
	ID          string          `json:"id"`
	Integration string          `json:"integration"`
	MessageID   string          `json:"messageId"`
	Type        *string         `json:"type"`
	Status      string          `json:"status"`
	Attempts    int             `json:"attempts"`
	JobID       *string         `json:"jobId"`
	Result      json.RawMessage `json:"result"`
	Error       json.RawMessage `json:"error"`
	Payload     json.RawMessage `json:"payload"`
	ReceivedAt  string          `json:"receivedAt"`
	ProcessedAt string          `json:"processedAt"`
	// JobNumber is the number of the job the message touched; Reference the external id (or job number) the
	// mapping reads from the message. Both are null when they cannot be worked out.
	JobNumber *string `json:"jobNumber"`
	Reference *string `json:"reference"`
}

// describe fills in what a message is about (its job's number, its external reference) for the log.
func describe(ctx context.Context, q db.Querier, integ *integrationRow, views []MessageView) error {
	ids := []string{}
	for _, v := range views {
		if v.JobID != nil {
			ids = append(ids, *v.JobID)
		}
	}
	numbers, err := jobNumbers(ctx, q, ids)
	if err != nil {
		return err
	}
	cfg, _ := compileConfig(integ.Config)
	for i := range views {
		v := &views[i]
		if v.JobID != nil {
			if n, ok := numbers[*v.JobID]; ok {
				v.JobNumber = &n
			}
		}
		var payload map[string]any
		if json.Unmarshal(v.Payload, &payload) == nil {
			if ref := cfg.reference(payload); ref != "" {
				v.Reference = &ref
			}
		}
	}
	return nil
}

func messageView(m *messageRow) MessageView {
	return MessageView{ID: m.ID, Integration: m.Integration, MessageID: m.MessageID, Type: m.Type, Status: m.Status, Attempts: m.Attempts,
		JobID: m.JobID, Result: m.Result, Error: m.Error, Payload: m.Payload, ReceivedAt: httpx.ISOTime(m.ReceivedAt), ProcessedAt: httpx.ISOTime(m.ProcessedAt)}
}

func getIntegration(ctx context.Context, q db.Querier, key string) (*integrationRow, error) {
	r, err := scanIntegration(q.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1", key))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound(fmt.Sprintf("Integration '%s'", key))
		}
		return nil, err
	}
	return r, nil
}

func nullable(b []byte) any {
	if b == nil {
		return nil
	}
	return string(b)
}

// invalidConfig is the answer to a config that does not compile.
func invalidConfig(problems []Problem) error {
	msg := problems[0].Message
	if len(problems) > 1 {
		msg = fmt.Sprintf("%s (and %d more)", msg, len(problems)-1)
	}
	return httpx.Unprocessable("invalid_config", "The integration's config is invalid: "+msg, map[string]any{"problems": problems})
}

// errorObject is how a refused message's error is stored and shown.
func errorObject(he *httpx.Error) map[string]any {
	e := map[string]any{"status": he.Status, "code": he.Code, "message": he.Title}
	if he.Details != nil {
		e["details"] = he.Details
	}
	return e
}

// run runs a stored message through its integration's mapping and records the outcome. Data errors are kept as
// `failed` for replay.
func run(ctx context.Context, pool *pgxpool.Pool, integ *integrationRow, messageID string, payload map[string]any, requestID string) (*messageRow, error) {
	if integ.Adapter != GenericAdapter {
		return nil, fmt.Errorf("integration '%s' uses unknown adapter '%s'", integ.Key, integ.Adapter)
	}
	principal, err := auth.LoadActivePrincipal(ctx, pool, integ.ClientID, "")
	if err != nil {
		return nil, err
	}
	if principal == nil {
		return nil, httpx.Forbidden(fmt.Sprintf("the API client for integration '%s' is disabled", integ.Key))
	}
	e := &engine{ctx: ctx, c: jobs.Ctx{DB: pool, Principal: principal, RequestID: requestID}, key: integ.Key, messageID: messageID}
	status := ""
	var jobID *string
	var result, errObj []byte
	outcome, err := func() (*Outcome, error) {
		cfg, problems := compileConfig(integ.Config)
		if problems != nil {
			return nil, invalidConfig(problems)
		}
		e.cfg = cfg
		return e.run(payload)
	}()
	if err != nil {
		// Only the sender's data, the mapping or the job's state can cause a 4xx; anything else is ours, and the
		// sender should retry.
		var he *httpx.Error
		if !errors.As(err, &he) || he.Status >= 500 {
			return nil, err
		}
		status = "failed"
		errObj, _ = json.Marshal(errorObject(he))
		if s, ok := he.Details["jobId"].(string); ok {
			jobID = &s
		}
	} else {
		status = outcome.Status
		jobID = outcome.JobID
		result, _ = json.Marshal(outcome.Result)
	}
	// The type as the envelope reads it; a missing type is stored as NULL, an empty string as ''.
	typ := e.Type
	if typ == nil {
		if s, ok := payload["type"].(string); ok {
			typ = &s
		}
	}
	payloadJSON, _ := json.Marshal(payload)
	return scanMessage(pool.QueryRow(ctx,
		`INSERT INTO integration_messages (id, integration, message_id, type, payload, status, job_id, result, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (integration, message_id) DO UPDATE SET
       status = EXCLUDED.status, attempts = integration_messages.attempts + 1, job_id = COALESCE(EXCLUDED.job_id, integration_messages.job_id),
       result = EXCLUDED.result, error = EXCLUDED.error, processed_at = now()
     RETURNING `+messageColumns,
		ids.New("msg"), integ.Key, messageID, typ, string(payloadJSON), status, jobID, nullable(result), nullable(errObj)))
}

// DryRunInput is the body of POST /integrations/{key}/dry-run.
type DryRunInput struct {
	Message map[string]any  `json:"message"`
	Config  json.RawMessage `json:"config"`
}

// DryRunResult says what a message would do.
type DryRunResult struct {
	Type       *string        `json:"type"`
	Matched    bool           `json:"matched"`
	Status     string         `json:"status"`
	JobID      *string        `json:"jobId"`
	Result     map[string]any `json:"result"`
	Error      map[string]any `json:"error"`
	Values     map[string]any `json:"values"`
	Operations []OpReport     `json:"operations"`
}

// DryRun runs a sample message through the integration's mapping (or a draft config) without changing anything:
// jobs are looked up, but nothing is created, changed or sent. Guards are checked where the job exists.
func DryRun(ctx context.Context, pool *pgxpool.Pool, key string, in DryRunInput, caller *httpx.Principal) (*DryRunResult, error) {
	integ, err := scanIntegration(pool.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1", key))
	if err != nil && !db.IsNoRows(err) {
		return nil, err
	}
	raw := in.Config
	if len(raw) == 0 || string(raw) == "null" {
		if integ == nil {
			return nil, httpx.NotFound(fmt.Sprintf("Integration '%s'", key))
		}
		raw = integ.Config
	}
	cfg, problems := compileConfig(raw)
	if problems != nil {
		return nil, invalidConfig(problems)
	}
	// Reads go through the integration's own client where it has one, so they see what a real message would.
	principal := caller
	if integ != nil {
		if p, err := auth.LoadActivePrincipal(ctx, pool, integ.ClientID, ""); err != nil {
			return nil, err
		} else if p != nil {
			principal = p
		}
	}
	e := &engine{ctx: ctx, c: jobs.Ctx{DB: pool, Principal: principal}, dry: true, key: key, messageID: "dry-run", cfg: cfg}
	out := &DryRunResult{Operations: []OpReport{}}
	outcome, err := e.run(in.Message)
	out.Type, out.Values = e.Type, e.Values
	if out.Values == nil {
		out.Values = map[string]any{}
	}
	if e.Type != nil {
		out.Matched = cfg.message(*e.Type) != nil
	}
	if e.reports != nil {
		out.Operations = e.reports
	}
	if err != nil {
		var he *httpx.Error
		if !errors.As(err, &he) || he.Status >= 500 {
			return nil, err
		}
		out.Status, out.Error = "failed", errorObject(he)
		if s, ok := he.Details["jobId"].(string); ok {
			out.JobID = &s
		}
		return out, nil
	}
	out.Status, out.JobID, out.Result = outcome.Status, outcome.JobID, outcome.Result
	return out, nil
}

// Received is the answer to an inbound message.
type Received struct {
	Duplicate bool        `json:"duplicate"`
	Message   MessageView `json:"message"`
}

// Receive handles one message from an external system. Messages are signed per the Standard Webhooks spec with the
// integration's inbound secret; `webhook-id` de-duplicates retries. A message that already succeeded is not run
// again.
func Receive(ctx context.Context, pool *pgxpool.Pool, inKey []byte, key, id, timestamp, signature, rawBody, requestID string) (*Received, error) {
	integ, err := scanIntegration(pool.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1 AND active", key))
	if err != nil && !db.IsNoRows(err) {
		return nil, err
	}
	// Same answer for unknown, inactive and badly signed: callers learn nothing without the secret.
	if integ == nil {
		return nil, httpx.Unauthorized("invalid or missing webhook signature")
	}
	inbound, err := secrets.Unseal(inKey, integ.InboundSecret)
	if err != nil {
		// Fail closed: without the secret nothing can be verified. The server log says why; the caller learns nothing.
		slog.Error("integration inbound secret cannot be decrypted (the server's token secret changed); rotate the secret",
			"integration", key, "err", err)
		return nil, httpx.Unauthorized("invalid or missing webhook signature")
	}
	if !webhooks.Verify(inbound, id, timestamp, signature, rawBody) {
		return nil, httpx.Unauthorized("invalid or missing webhook signature")
	}
	// An integration that checks a URL takes its messages from there only; a push would bypass its settings.
	if integ.Mode == ModePoll {
		return nil, httpx.Conflict("integration_polls", fmt.Sprintf("Integration '%s' checks a URL for new items instead of "+
			"receiving pushed messages, so this message was not accepted. Send it to the URL the integration checks, or "+
			"switch the integration to receive messages in Operations > Integrations.", key))
	}
	var parsed any
	if err := json.Unmarshal([]byte(rawBody), &parsed); err != nil {
		return nil, httpx.BadRequest("invalid_json", "body is not valid JSON")
	}
	payload, ok := parsed.(map[string]any)
	if !ok {
		return nil, httpx.BadRequest("invalid_message", "body must be a JSON object")
	}
	seen, err := scanMessage(pool.QueryRow(ctx, "SELECT "+messageColumns+" FROM integration_messages WHERE integration = $1 AND message_id = $2", key, id))
	if err != nil && !db.IsNoRows(err) {
		return nil, err
	}
	if seen != nil && seen.Status != "failed" {
		return &Received{Duplicate: true, Message: messageView(seen)}, nil
	}
	m, err := run(ctx, pool, integ, id, payload, requestID)
	if err != nil {
		return nil, err
	}
	return &Received{Message: messageView(m)}, nil
}

// Replay runs a stored message again (after fixing the job or the config).
func Replay(ctx context.Context, pool *pgxpool.Pool, key, id, requestID string) (*MessageView, error) {
	integ, err := getIntegration(ctx, pool, key)
	if err != nil {
		return nil, err
	}
	m, err := scanMessage(pool.QueryRow(ctx, "SELECT "+messageColumns+" FROM integration_messages WHERE integration = $1 AND id = $2", key, id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Message")
		}
		return nil, err
	}
	if !integ.Active {
		return nil, httpx.Conflict("integration_inactive", fmt.Sprintf("integration '%s' is inactive", key))
	}
	var payload map[string]any
	_ = json.Unmarshal(m.Payload, &payload)
	out, err := run(ctx, pool, integ, m.MessageID, payload, requestID)
	if err != nil {
		return nil, err
	}
	views := []MessageView{messageView(out)}
	if err := describe(ctx, pool, integ, views); err != nil {
		return nil, err
	}
	return &views[0], nil
}

// List lists integrations with their last 24 hours of traffic.
func List(ctx context.Context, q db.Querier) ([]IntegrationView, error) {
	rows, err := q.Query(ctx,
		`SELECT `+qualified("i", integrationColumns)+`,
            count(m.*) FILTER (WHERE m.status = 'processed')::int AS processed,
            count(m.*) FILTER (WHERE m.status = 'ignored')::int AS ignored,
            count(m.*) FILTER (WHERE m.status = 'failed')::int AS failed,
            (SELECT max(received_at) FROM integration_messages WHERE integration = i.key) AS last_at
     FROM integrations i LEFT JOIN integration_messages m ON m.integration = i.key AND m.processed_at > now() - interval '24 hours'
     GROUP BY i.key ORDER BY i.key`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []IntegrationView{}
	for rows.Next() {
		var c counts
		var last *time.Time
		r, err := scanIntegration(rows, &c.Processed, &c.Ignored, &c.Failed, &last)
		if err != nil {
			return nil, err
		}
		v := integrationView(r)
		v.Last24h = &c
		if last != nil {
			v.LastMessageAt, _ = json.Marshal(httpx.ISOTime(*last))
		} else {
			v.LastMessageAt = json.RawMessage("null")
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// qualified prefixes each column of a list with a table alias.
func qualified(alias, columns string) string {
	parts := strings.Split(columns, ", ")
	for i, p := range parts {
		parts[i] = alias + "." + p
	}
	return strings.Join(parts, ", ")
}

// MessageFilter is the GET /integrations/{key}/messages query.
type MessageFilter struct {
	Status *string `json:"status"`
	JobID  *string `json:"jobId"`
	Before *string `json:"before"`
	Limit  *int    `json:"limit"`
}

// Messages lists received messages, newest first.
func Messages(ctx context.Context, q db.Querier, key string, f MessageFilter) (any, error) {
	integ, err := getIntegration(ctx, q, key)
	if err != nil {
		return nil, err
	}
	limit := 50
	if f.Limit != nil {
		limit = *f.Limit
	}
	rows, err := q.Query(ctx,
		`SELECT `+messageColumns+` FROM integration_messages WHERE integration = $1 AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR job_id = $3)
       AND ($4::text IS NULL OR id < $4)
     ORDER BY id DESC LIMIT $5`, key, f.Status, f.JobID, f.Before, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []MessageView{}
	var lastID string
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, messageView(m))
		lastID = m.ID
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	if err := describe(ctx, q, integ, items); err != nil {
		return nil, err
	}
	var next *string
	if len(items) == limit {
		next = &lastID
	}
	return struct {
		Items      []MessageView `json:"items"`
		NextCursor *string       `json:"nextCursor"`
	}{items, next}, nil
}

// PutInput is the body of PUT /integrations/{key}.
type PutInput struct {
	Adapter string          `json:"adapter"`
	Name    string          `json:"name"`
	Config  json.RawMessage `json:"config"`
	Active  *bool           `json:"active"`
	// Mode is push or poll; left out keeps the stored mode (push for a new integration). Poll is the URL check's
	// settings, required to switch to poll unless already stored; left out keeps them.
	Mode *string    `json:"mode"`
	Poll *PollInput `json:"poll"`
}

// PutResult is the answer to PUT /integrations/{key}.
type PutResult struct {
	Created       bool            `json:"created"`
	Integration   IntegrationView `json:"integration"`
	InboundSecret *string         `json:"inboundSecret"`
}

// resolveConfig turns a PUT body into the config to store: the generic adapter takes its config as given; a template
// key (bss, onecall, gis) as `adapter` starts from that template, with `config` read as settings laid over the
// template's own, unless it is a full config (it has `messages`). nil keeps the stored config.
func resolveConfig(in PutInput, creating bool) (json.RawMessage, error) {
	given := len(in.Config) > 0 && string(in.Config) != "null"
	if in.Adapter == GenericAdapter || in.Adapter == "" {
		if !given && creating {
			return json.RawMessage(`{"settings":{},"messages":[]}`), nil
		}
		if !given {
			return nil, nil
		}
		return in.Config, nil
	}
	p := findPreset(in.Adapter)
	if p == nil {
		known := []string{GenericAdapter}
		for _, p := range presets {
			known = append(known, p.Key)
		}
		return nil, httpx.BadRequest("unknown_adapter", fmt.Sprintf("unknown adapter '%s'; known: %s", in.Adapter, strings.Join(known, ", ")))
	}
	if !given {
		if creating {
			return p.Config, nil
		}
		return nil, nil
	}
	var m map[string]any
	if err := json.Unmarshal(in.Config, &m); err != nil {
		return nil, httpx.BadRequest("invalid_config", "config must be an object")
	}
	if _, full := m["messages"]; full {
		if _, ok := m["preset"]; !ok {
			return withPreset(in.Config, p.Key)
		}
		return in.Config, nil
	}
	return fromPreset(p, m)
}

// Put creates an integration (with its own service API client and inbound secret, returned once) or updates one.
// The config is validated first; problems come back with their paths.
func Put(ctx context.Context, pool *pgxpool.Pool, sealKey, inKey []byte, key string, in PutInput) (*PutResult, error) {
	if _, err := resolveConfig(in, true); err != nil {
		return nil, err
	}
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*PutResult, error) {
		existing, err := scanIntegration(tx.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1 FOR UPDATE", key))
		if err != nil && !db.IsNoRows(err) {
			return nil, err
		}
		config, err := resolveConfig(in, existing == nil)
		if err != nil {
			return nil, err
		}
		if config != nil {
			if problems := ValidateConfig(config); problems != nil {
				return nil, invalidConfig(problems)
			}
		}
		// The mode and the URL check's settings.
		mode := ModePush
		var stored *pollSettings
		var storedSealed *string
		if existing != nil {
			mode, stored, storedSealed = existing.Mode, existing.pollSettings(), existing.PollAuthSealed
		}
		before := mode
		if in.Mode != nil {
			mode = *in.Mode
		}
		var settings *pollSettings
		var sealed sealedChange
		if in.Poll != nil {
			var problems []Problem
			if settings, sealed, problems = resolvePoll(in.Poll, stored, storedSealed, sealKey); problems != nil {
				return nil, invalidPoll(problems)
			}
		} else if mode == ModePoll && stored == nil {
			return nil, invalidPoll([]Problem{{"/poll/url", "Enter the URL to check."}})
		}
		reset := in.Poll != nil || (mode == ModePoll && before != ModePoll) || (in.Active != nil && *in.Active && existing != nil && !existing.Active)
		if existing != nil {
			if existing.Adapter != GenericAdapter {
				return nil, httpx.Conflict("adapter_fixed", fmt.Sprintf("integration '%s' uses the '%s' adapter; create a new integration to change it", key, existing.Adapter))
			}
			var cfg any
			if config != nil {
				cfg = string(config)
			}
			r, err := scanIntegration(tx.QueryRow(ctx,
				`UPDATE integrations SET name = $2, config = COALESCE($3::jsonb, config), active = COALESCE($4, active), updated_at = now() WHERE key = $1 RETURNING `+integrationColumns,
				key, in.Name, cfg, in.Active))
			if err != nil {
				return nil, err
			}
			if in.Active != nil {
				if _, err := tx.Exec(ctx, "UPDATE api_clients SET active = $2 WHERE id = $1", r.ClientID, *in.Active); err != nil {
					return nil, err
				}
			}
			if r, err = savePoll(ctx, tx, key, mode, settings, sealed, reset); err != nil {
				return nil, err
			}
			return &PutResult{Created: false, Integration: integrationView(r)}, nil
		}
		created, err := auth.CreateClient(ctx, tx, auth.NewClient{
			Name: "integration:" + key, Role: "service", Scopes: []string{"jobs:read", "jobs:write", "jobs:transition"}, Departments: []string{}})
		if err != nil {
			return nil, err
		}
		secret := webhooks.NewSecret()
		sealedSecret, err := secrets.Seal(inKey, secret)
		if err != nil {
			return nil, err
		}
		active := true
		if in.Active != nil {
			active = *in.Active
		}
		r, err := scanIntegration(tx.QueryRow(ctx,
			`INSERT INTO integrations (key, adapter, name, client_id, inbound_secret, config, active) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+integrationColumns,
			key, GenericAdapter, in.Name, created.Client.ID, sealedSecret, string(config), active))
		if err != nil {
			return nil, err
		}
		if r, err = savePoll(ctx, tx, key, mode, settings, sealed, true); err != nil {
			return nil, err
		}
		return &PutResult{Created: true, Integration: integrationView(r), InboundSecret: &secret}, nil
	})
}

// Delete removes an integration that never received a message. One with a message log stays (deactivate it
// instead), because the log is the record of what it did. Its service client is switched off with it.
func Delete(ctx context.Context, pool *pgxpool.Pool, key string) error {
	return db.WithTx(ctx, pool, func(tx pgx.Tx) error {
		integ, err := scanIntegration(tx.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1 FOR UPDATE", key))
		if err != nil {
			if db.IsNoRows(err) {
				return httpx.NotFound(fmt.Sprintf("Integration '%s'", key))
			}
			return err
		}
		var n int
		if err := tx.QueryRow(ctx, "SELECT count(*)::int FROM integration_messages WHERE integration = $1", key).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return httpx.Conflict("integration_in_use", fmt.Sprintf("'%s' has %d message(s) in its log, so it has to stay. Deactivate it instead.", integ.Name, n), map[string]any{"messages": n})
		}
		if _, err := tx.Exec(ctx, "DELETE FROM integrations WHERE key = $1", key); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "UPDATE api_clients SET active = false WHERE id = $1", integ.ClientID)
		return err
	})
}

// RotateSecret issues a new inbound signing secret (the old one stops working at once).
func RotateSecret(ctx context.Context, q db.Querier, inKey []byte, key string) (string, error) {
	if _, err := getIntegration(ctx, q, key); err != nil {
		return "", err
	}
	secret := webhooks.NewSecret()
	sealed, err := secrets.Seal(inKey, secret)
	if err != nil {
		return "", err
	}
	_, err = q.Exec(ctx, "UPDATE integrations SET inbound_secret = $2, updated_at = now() WHERE key = $1", key, sealed)
	return secret, err
}

// InboundKey is the key inbound signing secrets are sealed with, derived from the server's token secret.
func InboundKey(tokenSecret string) []byte {
	return secrets.DeriveKey(tokenSecret, "fieldline/integration-inbound/v1")
}

// SealPlainInboundSecrets seals inbound secrets stored in plain text by older versions. Run at start; idempotent, and
// safe with several servers starting at once (each row is only changed while it still holds the value that was read).
func SealPlainInboundSecrets(ctx context.Context, pool db.Querier, inKey []byte, log *slog.Logger) {
	rows, err := pool.Query(ctx, `SELECT key, inbound_secret FROM integrations WHERE inbound_secret NOT LIKE 'enc:v1:%'`)
	if err != nil {
		if log != nil {
			log.Error("credentials: reading inbound secrets failed", "err", err)
		}
		return
	}
	type plain struct{ key, secret string }
	var todo []plain
	for rows.Next() {
		var p plain
		if rows.Scan(&p.key, &p.secret) == nil {
			todo = append(todo, p)
		}
	}
	rows.Close()
	for _, p := range todo {
		sealed, err := secrets.Seal(inKey, p.secret)
		if err == nil {
			_, err = pool.Exec(ctx, `UPDATE integrations SET inbound_secret = $3 WHERE key = $1 AND inbound_secret = $2 AND inbound_secret NOT LIKE 'enc:v1:%'`, p.key, p.secret, sealed)
		}
		if log != nil {
			if err != nil {
				log.Error("credentials: sealing an inbound secret failed", "integration", p.key, "err", err)
			} else {
				log.Info("credentials: sealed a plain-text inbound secret", "integration", p.key)
			}
		}
	}
}

// MessageType describes one message a config understands.
type MessageType struct {
	Type        string `json:"type"`
	Description string `json:"description"`
}

func messageTypes(cfg json.RawMessage) []MessageType {
	out := []MessageType{}
	c, _ := compileConfig(cfg)
	if c != nil {
		for _, m := range c.messages {
			out = append(out, MessageType{m.Type, m.Description})
		}
	}
	return out
}

type catalogItem struct {
	Key            string          `json:"key"`
	Name           string          `json:"name"`
	Description    string          `json:"description"`
	Messages       []MessageType   `json:"messages"`
	ConfigDefaults json.RawMessage `json:"configDefaults"`
}

// Catalog lists what `adapter` can be: the configurable mapping, and each template under its own key (its
// configDefaults are the template's settings, as the old built-in adapters had them).
func Catalog() []catalogItem {
	out := []catalogItem{{GenericAdapter, "Configurable mapping",
		"Map each message type to job operations (create or update a job, run a workflow step, holds, notes, tasks...) without code. Start empty or from a template.",
		[]MessageType{}, json.RawMessage(`{"settings":{},"messages":[]}`)}}
	for _, p := range presets {
		out = append(out, catalogItem{p.Key, p.Name, p.Description, messageTypes(p.Config), presetSettings(p)})
	}
	return out
}

type presetItem struct {
	Key         string          `json:"key"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Messages    []MessageType   `json:"messages"`
	Config      json.RawMessage `json:"config"`
}

// PresetCatalog lists the templates with their full configs.
func PresetCatalog() []presetItem {
	out := []presetItem{}
	for _, p := range presets {
		out = append(out, presetItem{p.Key, p.Name, p.Description, messageTypes(p.Config), p.Config})
	}
	return out
}

type opFieldView struct {
	Name     string   `json:"name"`
	Kind     string   `json:"kind"` // expression | choice | map | boolean
	Required bool     `json:"required"`
	Choices  []string `json:"choices,omitempty"`
	Keys     []string `json:"keys,omitempty"`
	Help     string   `json:"help,omitempty"`
}

type opView struct {
	Op       string        `json:"op"`
	Label    string        `json:"label"`
	NeedsJob bool          `json:"needsJob"`
	SetsJob  bool          `json:"setsJob"`
	Fields   []opFieldView `json:"fields"`
}

// Operations describes the operations a message type can run, for the mapping editor.
func Operations() []opView {
	kinds := map[fieldKind]string{kExpr: "expression", kChoice: "choice", kMap: "map", kBool: "boolean"}
	out := []opView{}
	for _, s := range opSpecs {
		v := opView{Op: s.Op, Label: s.Label, NeedsJob: s.NeedsJob, SetsJob: s.SetsJob, Fields: []opFieldView{}}
		for _, f := range append([]opField{fWhen}, s.fields...) {
			v.Fields = append(v.Fields, opFieldView{f.name, kinds[f.kind], f.required, f.choices, f.keys, f.help})
		}
		out = append(out, v)
	}
	return out
}
