// Package integrations is inbound integrations (src/integrations): adapters that turn an external system's signed
// messages (BSS service orders, 811 tickets, GIS features) into ordinary job commands, with the message log,
// replay and the admin routes.
package integrations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/willgoodson/fieldline/internal/auth"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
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
}

const integrationColumns = "key, adapter, name, client_id, inbound_secret, config, active, created_at, updated_at"

func scanIntegration(row pgx.Row, extra ...any) (*integrationRow, error) {
	var r integrationRow
	if err := row.Scan(append([]any{&r.Key, &r.Adapter, &r.Name, &r.ClientID, &r.InboundSecret, &r.Config, &r.Active, &r.CreatedAt, &r.UpdatedAt}, extra...)...); err != nil {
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
}

func integrationView(r *integrationRow) IntegrationView {
	cfg := r.Config
	if len(cfg) == 0 {
		cfg = json.RawMessage("{}")
	}
	return IntegrationView{Key: r.Key, Adapter: r.Adapter, Name: r.Name, ClientID: r.ClientID, Config: cfg, Active: r.Active,
		InboundURL: "/integrations/" + r.Key + "/inbound", CreatedAt: httpx.ISOTime(r.CreatedAt), UpdatedAt: httpx.ISOTime(r.UpdatedAt)}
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

func mergedConfig(a *Adapter, stored json.RawMessage) map[string]any {
	cfg := map[string]any{}
	_ = json.Unmarshal(a.ConfigDefaults, &cfg)
	var over map[string]any
	_ = json.Unmarshal(stored, &over)
	for k, v := range over {
		cfg[k] = v
	}
	return cfg
}

func nullable(b []byte) any {
	if b == nil {
		return nil
	}
	return string(b)
}

// run runs a stored message through its adapter and records the outcome. Data errors are kept as `failed` for
// replay.
func run(ctx context.Context, pool *pgxpool.Pool, integ *integrationRow, messageID string, payload map[string]any, requestID string) (*messageRow, error) {
	adapter := adapters[integ.Adapter]
	if adapter == nil {
		return nil, fmt.Errorf("integration '%s' uses unknown adapter '%s'", integ.Key, integ.Adapter)
	}
	principal, err := auth.LoadActivePrincipal(ctx, pool, integ.ClientID, "")
	if err != nil {
		return nil, err
	}
	if principal == nil {
		return nil, httpx.Forbidden(fmt.Sprintf("the API client for integration '%s' is disabled", integ.Key))
	}
	var typ *string
	if s, ok := payload["type"].(string); ok {
		typ = &s
	}

	status := ""
	var jobID *string
	var result, errObj []byte
	outcome, err := func() (*Outcome, error) {
		if typ == nil || *typ == "" {
			return nil, httpx.BadRequest("invalid_message", "message needs a string `type`")
		}
		data, ok := payload["data"].(map[string]any)
		if !ok {
			return nil, httpx.BadRequest("invalid_message", "message needs an object `data`")
		}
		return adapter.Handle(ctx, adapterCtx{c: jobs.Ctx{DB: pool, Principal: principal, RequestID: requestID}, config: mergedConfig(adapter, integ.Config)}, *typ, data)
	}()
	if err != nil {
		// Only the sender's data or the job's state can cause a 4xx; anything else is ours, and the sender should retry.
		var he *httpx.Error
		if !errors.As(err, &he) || he.Status >= 500 {
			return nil, err
		}
		status = "failed"
		e := map[string]any{"status": he.Status, "code": he.Code, "message": he.Title}
		if he.Details != nil {
			e["details"] = he.Details
		}
		errObj, _ = json.Marshal(e)
		if s, ok := he.Details["jobId"].(string); ok {
			jobID = &s
		}
	} else {
		status = outcome.Status
		jobID = outcome.JobID
		result, _ = json.Marshal(outcome.Result)
	}
	// A missing type is stored as NULL, an empty string as ''.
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

// Received is the answer to an inbound message.
type Received struct {
	Duplicate bool        `json:"duplicate"`
	Message   MessageView `json:"message"`
}

// Receive handles one message from an external system. Messages are signed per the Standard Webhooks spec with the
// integration's inbound secret; `webhook-id` de-duplicates retries. A message that already succeeded is not run
// again.
func Receive(ctx context.Context, pool *pgxpool.Pool, key, id, timestamp, signature, rawBody, requestID string) (*Received, error) {
	integ, err := scanIntegration(pool.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1 AND active", key))
	if err != nil && !db.IsNoRows(err) {
		return nil, err
	}
	// Same answer for unknown, inactive and badly signed: callers learn nothing without the secret.
	if integ == nil || !webhooks.Verify(integ.InboundSecret, id, timestamp, signature, rawBody) {
		return nil, httpx.Unauthorized("invalid or missing webhook signature")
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
	v := messageView(out)
	return &v, nil
}

// List lists integrations with their last 24 hours of traffic.
func List(ctx context.Context, q db.Querier) ([]IntegrationView, error) {
	rows, err := q.Query(ctx,
		`SELECT i.key, i.adapter, i.name, i.client_id, i.inbound_secret, i.config, i.active, i.created_at, i.updated_at,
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

// MessageFilter is the GET /integrations/{key}/messages query.
type MessageFilter struct {
	Status *string `json:"status"`
	JobID  *string `json:"jobId"`
	Before *string `json:"before"`
	Limit  *int    `json:"limit"`
}

// Messages lists received messages, newest first.
func Messages(ctx context.Context, q db.Querier, key string, f MessageFilter) (any, error) {
	if _, err := getIntegration(ctx, q, key); err != nil {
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
}

// PutResult is the answer to PUT /integrations/{key}.
type PutResult struct {
	Created       bool            `json:"created"`
	Integration   IntegrationView `json:"integration"`
	InboundSecret *string         `json:"inboundSecret"`
}

// Put creates an integration (with its own service API client and inbound secret, returned once) or updates one.
func Put(ctx context.Context, pool *pgxpool.Pool, key string, in PutInput) (*PutResult, error) {
	if adapters[in.Adapter] == nil {
		return nil, httpx.BadRequest("unknown_adapter", fmt.Sprintf("unknown adapter '%s'; known: %s", in.Adapter, strings.Join(AdapterKeys, ", ")))
	}
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*PutResult, error) {
		existing, err := scanIntegration(tx.QueryRow(ctx, "SELECT "+integrationColumns+" FROM integrations WHERE key = $1 FOR UPDATE", key))
		if err != nil && !db.IsNoRows(err) {
			return nil, err
		}
		if existing != nil {
			if existing.Adapter != in.Adapter {
				return nil, httpx.Conflict("adapter_fixed", fmt.Sprintf("integration '%s' uses the '%s' adapter; create a new integration to change it", key, existing.Adapter))
			}
			var cfg any
			if len(in.Config) > 0 {
				cfg = string(in.Config)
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
			return &PutResult{Created: false, Integration: integrationView(r)}, nil
		}
		created, err := auth.CreateClient(ctx, tx, auth.NewClient{
			Name: "integration:" + key, Role: "service", Scopes: []string{"jobs:read", "jobs:write", "jobs:transition"}, Departments: []string{}})
		if err != nil {
			return nil, err
		}
		secret := webhooks.NewSecret()
		cfg := "{}"
		if len(in.Config) > 0 {
			cfg = string(in.Config)
		}
		active := true
		if in.Active != nil {
			active = *in.Active
		}
		r, err := scanIntegration(tx.QueryRow(ctx,
			`INSERT INTO integrations (key, adapter, name, client_id, inbound_secret, config, active) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+integrationColumns,
			key, in.Adapter, in.Name, created.Client.ID, secret, cfg, active))
		if err != nil {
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
func RotateSecret(ctx context.Context, q db.Querier, key string) (string, error) {
	if _, err := getIntegration(ctx, q, key); err != nil {
		return "", err
	}
	secret := webhooks.NewSecret()
	_, err := q.Exec(ctx, "UPDATE integrations SET inbound_secret = $2, updated_at = now() WHERE key = $1", key, secret)
	return secret, err
}

type catalogItem struct {
	Key            string          `json:"key"`
	Name           string          `json:"name"`
	Description    string          `json:"description"`
	Messages       []MessageType   `json:"messages"`
	ConfigDefaults json.RawMessage `json:"configDefaults"`
}

// Catalog lists the adapters an integration can use.
func Catalog() []catalogItem {
	out := []catalogItem{}
	for _, k := range AdapterKeys {
		a := adapters[k]
		out = append(out, catalogItem{a.Key, a.Name, a.Description, a.Messages, a.ConfigDefaults})
	}
	return out
}
