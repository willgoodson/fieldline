// Package transforms is the outbound payload transforms (src/integrations/transforms.ts). A webhook subscription
// normally receives each event as a CloudEvent. One with a transform instead receives the payload a particular
// receiver expects (a billing system, an 811 provider), built from the event and the current record. Returning
// nil skips the event: the delivery is marked `skipped` and nothing is sent. Transforms only read.
package transforms

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// Transform is one payload builder.
type Transform struct {
	Key         string
	Name        string
	Description string
	// EventTypes the transform acts on; a subscription using it should subscribe to these.
	EventTypes []string
	// Apply returns the payload, or nil to skip the event.
	Apply func(ctx context.Context, q db.Querier, e events.Row, config map[string]any) (Obj, error)
}

// Keys in registration order (billing, onecall, alert, then the data-driven template).
var Keys = []string{"billing.v1", "onecall.v1", "alert.v1", TemplateKey}

// Get finds a transform by key.
func Get(key string) *Transform { return registry[key] }

// All lists the transforms in registration order.
func All() []*Transform {
	out := make([]*Transform, len(Keys))
	for i, k := range Keys {
		out[i] = registry[k]
	}
	return out
}

// KnownList is the `known:` part of the unknown-transform message.
func KnownList() string { return strings.Join(Keys, ", ") }

func strs(v any) ([]string, bool) {
	arr, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, len(arr))
	for i, x := range arr {
		s, ok := x.(string)
		if !ok {
			return nil, false
		}
		out[i] = s
	}
	return out, true
}

func currentJob(ctx context.Context, q db.Querier, e events.Row) *jobs.JobView {
	if e.JobID == nil {
		return nil
	}
	row, err := jobs.FetchJob(ctx, q, *e.JobID, nil)
	if err != nil {
		return nil
	}
	v := jobs.View(row)
	return &v
}

func eventData(e events.Row) map[string]any {
	m := map[string]any{}
	_ = json.Unmarshal(e.Data, &m)
	if m == nil {
		m = map[string]any{}
	}
	return m
}

func strOrNil(v any) any {
	if s, ok := v.(string); ok {
		return s
	}
	return nil
}

var registry = map[string]*Transform{
	"billing.v1": {
		Key:  "billing.v1",
		Name: "Billing: completed work orders",
		Description: "Sends `work_order.completed` when a job completes (or a workflow `send` action names this target), with its external references (for example the BSS order to activate) " +
			"and its approved time & materials summed per code and company. Config: `jobTypes` (optional list) limits which jobs are sent.",
		EventTypes: []string{"job.completed", "job.sent"},
		Apply:      applyBilling,
	},
	"onecall.v1": {
		Key:  "onecall.v1",
		Name: "811 one-call: locate requests",
		Description: "Sends `locate.requested` when a locate hold is added to a job (or a workflow `send` action names this target), with where and when digging will happen. " +
			"The provider answers through its inbound integration (`ticket.created`, then `ticket.responded`), quoting `callbackRef`. " +
			"Config: `holdTypes` (default [\"locate_pending\"]), `excavator` (company details sent with every request), `dateField` (custom field holding the dig date, default \"scheduled_date\").",
		EventTypes: []string{"hold.added", "job.sent"},
		Apply:      applyOnecall,
	},
	"alert.v1": {
		Key:  "alert.v1",
		Name: "Alerts: SMS / email / chat gateway",
		Description: "Sends `alert` with the message, urgency and job link when a workflow `notify` action names this target. " +
			"The gateway decides who gets it (for example an on-call rota). Config: `baseUrl` (to build a job link).",
		EventTypes: []string{"job.notified"},
		Apply:      applyAlert,
	},
	TemplateKey: {
		Key:  TemplateKey,
		Name: "Template: your own payload",
		Description: "Builds the payload from a template in the config instead of code, for chat rooms, automation tools and email. " +
			"Config: `body` (any JSON; texts may hold {{ expressions }} such as {{ summary }}, {{ job.number }}, {{ link }}), `format` (json, form or text), " +
			"`headers` (extra non-secret HTTP headers; credentials go in the destination's auth and a template reads a body secret as {{ secret }}), " +
			"`subject` and `text` (for email), `baseUrl` (for job links). Start from a preset in GET /webhooks/presets.",
		EventTypes: []string{},
		Apply:      applyTemplate,
	},
}

func applyBilling(ctx context.Context, q db.Querier, e events.Row, config map[string]any) (Obj, error) {
	if e.Type != "job.completed" && e.Type != "job.sent" {
		return nil, nil
	}
	job := currentJob(ctx, q, e)
	if job == nil {
		return nil, nil
	}
	if only, ok := strs(config["jobTypes"]); ok {
		found := false
		for _, t := range only {
			if t == job.JobType {
				found = true
			}
		}
		if !found {
			return nil, nil
		}
	}
	rows, err := q.Query(ctx,
		`SELECT u.code, u.kind, u.unit, sum(u.quantity)::text AS quantity, o.key AS org_key, count(*)::int AS entries
       FROM usage_entries u LEFT JOIN orgs o ON o.id = u.org_id
       WHERE u.job_id = $1 AND u.status = 'approved'
       GROUP BY u.code, u.kind, u.unit, o.key ORDER BY o.key, u.code`, job.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	lines := []any{}
	for rows.Next() {
		var code, kind, unit, qty string
		var org *string
		var entries int
		if err := rows.Scan(&code, &kind, &unit, &qty, &org, &entries); err != nil {
			return nil, err
		}
		n := json.Number(qty)
		f, err := n.Float64()
		if err != nil {
			return nil, err
		}
		lines = append(lines, Obj{{"code", code}, {"kind", kind}, {"unit", unit}, {"quantity", f}, {"company", org}, {"entries", entries}})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var pending int
	if err := q.QueryRow(ctx, `SELECT count(*)::int FROM usage_entries WHERE job_id = $1 AND status = 'submitted'`, job.ID).Scan(&pending); err != nil {
		return nil, err
	}
	completedAt := httpx.ISOTime(e.OccurredAt)
	if job.ClosedAt != nil {
		completedAt = *job.ClosedAt
	}
	return Obj{
		{"type", "work_order.completed"},
		{"eventId", e.ID},
		{"workOrder", job.Number},
		{"jobId", job.ID},
		{"jobType", job.JobType},
		{"title", job.Title},
		{"completedAt", completedAt},
		{"note", strOrNil(eventData(e)["note"])},
		{"address", job.Address},
		{"externalRefs", job.ExternalRefs},
		{"assignedOrgId", job.AssignedOrgID},
		{"lines", lines},
		{"unreviewedEntries", pending},
	}, nil
}

type holdRef struct {
	id     string
	typ    string
	reason *string
}

func applyOnecall(ctx context.Context, q db.Querier, e events.Row, config map[string]any) (Obj, error) {
	types, ok := strs(config["holdTypes"])
	if !ok {
		types = []string{"locate_pending"}
	}
	has := func(t string) bool {
		for _, x := range types {
			if x == t {
				return true
			}
		}
		return false
	}
	data := eventData(e)
	var hold *holdRef
	if h, ok := data["hold"].(map[string]any); ok {
		hold = &holdRef{}
		hold.id, _ = h["id"].(string)
		hold.typ, _ = h["type"].(string)
		if r, ok := h["reason"].(string); ok {
			hold.reason = &r
		}
	}
	if e.Type == "job.sent" {
		// A workflow `send` action: request the locate for the job's open locate hold, if any.
		var h holdRef
		err := q.QueryRow(ctx,
			`SELECT id, type, reason FROM holds WHERE job_id = $1 AND cleared_at IS NULL AND type = ANY($2) ORDER BY created_at DESC LIMIT 1`,
			e.JobID, types).Scan(&h.id, &h.typ, &h.reason)
		switch {
		case err == nil:
			hold = &h
		case db.IsNoRows(err):
			var reason *string
			if n, ok := data["note"].(string); ok {
				reason = &n
			}
			first := ""
			if len(types) > 0 {
				first = types[0]
			}
			hold = &holdRef{typ: first, reason: reason}
		default:
			return nil, err
		}
	} else if e.Type != "hold.added" || hold == nil || !has(hold.typ) {
		return nil, nil
	}
	job := currentJob(ctx, q, e)
	if job == nil || job.Stage.Category == "done" || job.Stage.Category == "cancelled" {
		return nil, nil
	}
	dateField := "scheduled_date"
	if s, ok := config["dateField"].(string); ok {
		dateField = s
	}
	var custom map[string]any
	_ = json.Unmarshal(job.CustomData, &custom)
	var holdID any
	if hold.id != "" {
		holdID = hold.id
	}
	return Obj{
		{"type", "locate.requested"},
		{"requestId", e.ID},
		{"callbackRef", job.Number},
		{"holdId", holdID},
		{"workType", job.JobType},
		{"description", job.Title},
		{"address", job.Address},
		{"location", job.Location},
		{"excavationDate", strOrNil(custom[dateField])},
		{"excavator", config["excavator"]},
		{"notes", hold.reason},
	}, nil
}

func applyAlert(ctx context.Context, q db.Querier, e events.Row, config map[string]any) (Obj, error) {
	if e.Type != "job.notified" {
		return nil, nil
	}
	job := currentJob(ctx, q, e)
	var link any
	if base, ok := config["baseUrl"].(string); ok && job != nil {
		link = strings.TrimSuffix(base, "/") + "/portal/#job=" + job.ID
	}
	// The values are passed on as stored, so nested members keep their order.
	data := map[string]json.RawMessage{}
	for _, kv := range Members(e.Data) {
		data[kv.K] = kv.V.(json.RawMessage)
	}
	out := Obj{{"type", "alert"}, {"eventId", e.ID}}
	// JSON.stringify leaves out members whose value is undefined.
	if v, ok := data["message"]; ok {
		out = append(out, KV{"message", v})
	}
	out = append(out, KV{"urgent", string(data["urgent"]) == "true"})
	if v, ok := data["audience"]; ok {
		out = append(out, KV{"audience", v})
	}
	var jv any
	if job != nil {
		jv = Obj{{"id", job.ID}, {"number", job.Number}, {"title", job.Title}, {"stage", job.Stage.Name}, {"address", job.Address}}
	}
	return append(out, KV{"job", jv}, KV{"link", link}), nil
}
