package integrations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// Adapters translate one external system's messages into ordinary Fieldline commands, run as the integration's own API
// client (src/integrations/adapters.ts). They hold no special powers: every change goes through the same
// services, guards and events as any other caller. Each handler is idempotent, because senders retry.

// Outcome is what an adapter did with a message.
type Outcome struct {
	Status string // processed | ignored
	JobID  *string
	Result map[string]any
}

// MessageType describes one message an adapter understands.
type MessageType struct {
	Type        string `json:"type"`
	Description string `json:"description"`
}

// Adapter is an inbound adapter.
type Adapter struct {
	Key         string
	Name        string
	Description string
	Messages    []MessageType
	// ConfigDefaults are the config keys the adapter understands, with their defaults, for the admin page.
	ConfigDefaults json.RawMessage
	Handle         func(ctx context.Context, a adapterCtx, typ string, data map[string]any) (*Outcome, error)
}

type adapterCtx struct {
	c      jobs.Ctx
	config map[string]any
}

// AdapterKeys in registration order, as Object.keys(ADAPTERS).
var AdapterKeys = []string{"bss", "onecall", "gis"}

var adapters = map[string]*Adapter{}

func init() {
	for _, a := range []*Adapter{bss, onecall, gis} {
		adapters[a.Key] = a
	}
}

// --- small payload helpers ----------------------------------------------------

func unprocessable(code, msg string) error { return httpx.Unprocessable(code, msg) }

// str reads a required or optional non-empty string field; ok is false when an optional field is absent.
func str(data map[string]any, field string, optional bool) (string, bool, error) {
	v := data[field]
	if v == nil {
		if optional {
			return "", false, nil
		}
		return "", false, unprocessable("invalid_message", "data."+field+" is required")
	}
	s, isStr := v.(string)
	if !isStr || strings.TrimSpace(s) == "" {
		return "", false, unprocessable("invalid_message", "data."+field+" must be a non-empty string")
	}
	return s, true, nil
}

func obj(data map[string]any, field string, optional bool) (map[string]any, error) {
	v := data[field]
	if v == nil {
		if optional {
			return nil, nil
		}
		return nil, unprocessable("invalid_message", "data."+field+" is required")
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, unprocessable("invalid_message", "data."+field+" must be an object")
	}
	return m, nil
}

func cfgStr(config map[string]any, key, fallback string) string {
	if v, ok := config[key]; ok && v != nil {
		if s, ok := v.(string); ok {
			return s
		}
		return fmt.Sprint(v)
	}
	return fallback
}

func ignored(reason string, jobID *string) *Outcome {
	return &Outcome{Status: "ignored", JobID: jobID, Result: map[string]any{"reason": reason}}
}

func processed(jobID string, result map[string]any) *Outcome {
	return &Outcome{Status: "processed", JobID: &jobID, Result: result}
}

func jobByRef(ctx context.Context, q db.Querier, ref string) (string, error) {
	var id string
	err := q.QueryRow(ctx, "SELECT id FROM jobs WHERE number = $1 OR id = $1", ref).Scan(&id)
	if db.IsNoRows(err) {
		return "", nil
	}
	return id, err
}

type attemptResult struct {
	ok      bool
	code    string
	message string
}

// attempt runs a step whose refusal (guards, closed job) is an expected answer, not a failure.
func attempt(step func() error) (attemptResult, error) {
	err := step()
	if err == nil {
		return attemptResult{ok: true}, nil
	}
	var he *httpx.Error
	if errors.As(err, &he) && he.Status >= 400 && he.Status < 500 {
		msg := he.Title
		if raw, ok := he.Details["failures"]; ok {
			var failures []struct {
				Message string `json:"message"`
			}
			if b, e := json.Marshal(raw); e == nil && json.Unmarshal(b, &failures) == nil && len(failures) > 0 {
				parts := make([]string, len(failures))
				for i, f := range failures {
					parts[i] = f.Message
				}
				msg = strings.Join(parts, "; ")
			}
		}
		return attemptResult{code: he.Code, message: msg}, nil
	}
	return attemptResult{}, err
}

func raw(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

// --- BSS: service orders --------------------------------------------------------

var bss = &Adapter{
	Key:  "bss",
	Name: "BSS / CRM service orders",
	Description: "Turns service orders into field jobs, linked as `bss:<orderId>`. Updates change the job; cancellations cancel it. " +
		"Customer details stay in the BSS: the job keeps the account id, not the customer's name or phone.",
	Messages: []MessageType{
		{"service_order.created", "New order: creates the job (or updates it if it already exists)."},
		{"service_order.updated", "Changed order: updates address, location, tier or install method."},
		{"service_order.cancelled", "Cancelled order: cancels the job if it is still open."},
	},
	ConfigDefaults: json.RawMessage(`{"jobTypes":{"install":"drop_install"},"system":"bss","customFields":{"serviceTier":"service_tier","installMethod":"install_method"},"cancelTransition":"cancel","cancelReasonField":"cancel_reason"}`),
	Handle: func(ctx context.Context, a adapterCtx, typ string, data map[string]any) (*Outcome, error) {
		c, config := a.c, a.config
		system := cfgStr(config, "system", "bss")
		orderID, _, err := str(data, "orderId", false)
		if err != nil {
			return nil, err
		}

		if typ == "service_order.cancelled" {
			jobID, err := jobs.FindJobIDByExternalRef(ctx, c.DB, system, orderID)
			if err != nil {
				return nil, err
			}
			if jobID == "" {
				return ignored("no job for order "+orderID, nil), nil
			}
			job, err := jobs.FetchJob(ctx, c.DB, jobID, nil)
			if err != nil {
				return nil, err
			}
			if job.StageCategory == "done" || job.StageCategory == "cancelled" {
				return ignored("job is already "+job.StageCategory, &jobID), nil
			}
			reason, ok, err := str(data, "reason", true)
			if err != nil {
				return nil, err
			}
			if !ok {
				reason = "no reason given"
			}
			done, err := jobs.TransitionJob(ctx, c, jobID, jobs.TransitionInput{
				Transition: cfgStr(config, "cancelTransition", "cancel"),
				Input:      map[string]any{cfgStr(config, "cancelReasonField", "cancel_reason"): "Cancelled in BSS: " + reason},
			}, nil)
			if err != nil {
				return nil, err
			}
			return processed(jobID, map[string]any{"action": "cancelled", "number": done.Number}), nil
		}

		if typ != "service_order.created" && typ != "service_order.updated" {
			return ignored(fmt.Sprintf("unhandled message type '%s'", typ), nil), nil
		}
		orderType, _, err := str(data, "orderType", false)
		if err != nil {
			return nil, err
		}
		jobTypes := map[string]any{"install": "drop_install"}
		if m, ok := config["jobTypes"].(map[string]any); ok {
			jobTypes = m
		}
		jobType, _ := jobTypes[orderType].(string)
		if jobType == "" {
			return ignored(fmt.Sprintf("order type '%s' is not field work", orderType), nil), nil
		}
		address, err := obj(data, "address", false)
		if err != nil {
			return nil, err
		}
		customData := map[string]any{}
		if m, ok := config["customFields"].(map[string]any); ok {
			for from, to := range m {
				if v, present := data[from]; present {
					if t, ok := to.(string); ok {
						customData[t] = v
					}
				}
			}
		} else if _, set := config["customFields"]; !set {
			for from, to := range map[string]string{"serviceTier": "service_tier", "installMethod": "install_method"} {
				if v, present := data[from]; present {
					customData[to] = v
				}
			}
		}
		line1 := orderID
		if s, ok := address["line1"].(string); ok {
			line1 = s
		}
		label := orderType
		if orderType == "install" {
			label = "Drop install"
		}
		title := label + " – " + line1
		notes, hasNotes, err := str(data, "notes", true)
		if err != nil {
			return nil, err
		}
		status := any("open")
		if v := data["status"]; v != nil {
			status = v
		}
		snapshot := jsonObj(
			"accountId", data["accountId"], "orderType", orderType, "requestedDate", data["requestedDate"], "status", status)

		in := jobs.CreateInput{JobType: jobType, Title: title, Address: raw(address), Snapshot: snapshot}
		patch := jobs.Patch{Fields: map[string]any{"title": title, "address": address}, Order: []string{"title", "address"}}
		if loc := data["location"]; loc != nil {
			in.Location = raw(loc)
			patch.Fields["location"] = loc
			patch.Order = append(patch.Order, "location")
		}
		if hasNotes {
			in.Description = &notes
			patch.Fields["description"] = notes
			patch.Order = append(patch.Order, "description")
		}
		if len(customData) > 0 {
			in.CustomData = customData
			patch.Fields["customData"] = customData
			patch.Order = append(patch.Order, "customData")
		}
		var res *jobs.UpsertResult
		r, err := attempt(func() error {
			var e error
			res, e = jobs.UpsertByExternalRef(ctx, c, system, orderID, in, patch, nil)
			return e
		})
		if err != nil {
			return nil, err
		}
		if !r.ok {
			if r.code == "job_closed" {
				return ignored("the job is closed; order changes no longer apply", nil), nil
			}
			return nil, unprocessable(r.code, r.message)
		}
		action := "updated"
		if res.Created {
			action = "created"
		}
		return processed(res.Job.ID, map[string]any{"action": action, "number": res.Job.Number}), nil
	},
}

// jsonObj builds an object from key/value pairs, keeping their order.
func jsonObj(kv ...any) json.RawMessage {
	var b strings.Builder
	b.WriteByte('{')
	for i := 0; i < len(kv); i += 2 {
		if i > 0 {
			b.WriteByte(',')
		}
		k, _ := json.Marshal(kv[i])
		v, _ := json.Marshal(kv[i+1])
		b.Write(k)
		b.WriteByte(':')
		b.Write(v)
	}
	b.WriteByte('}')
	return json.RawMessage(b.String())
}

// --- 811 one-call: locate tickets -------------------------------------------------

var onecall = &Adapter{
	Key:  "onecall",
	Name: "811 one-call center",
	Description: "Answers to locate requests sent by the `onecall.v1` webhook transform. `ticket.created` links the ticket to the job and completes the " +
		"request task. `ticket.responded` records each utility's answer. When every utility has marked or cleared, the locate hold is cleared " +
		"and the job moves on if its workflow allows. A conflict creates a task for the locates department.",
	Messages: []MessageType{
		{"ticket.created", "The center accepted a request: data.ticketNumber, data.callbackRef (the job number), data.dueAt."},
		{"ticket.responded", "Utility answers: data.ticketNumber, data.responses [{ utility, status: marked | clear | conflict | pending }]."},
	},
	ConfigDefaults: json.RawMessage(`{"system":"onecall","holdType":"locate_pending","ticketField":"locate_ticket_number","requestTaskTitle":"Submit 811 locate request","readyTransition":"locates_complete","conflictDepartment":"locates"}`),
	Handle: func(ctx context.Context, a adapterCtx, typ string, data map[string]any) (*Outcome, error) {
		c, config := a.c, a.config
		system := cfgStr(config, "system", "onecall")
		ticket, _, err := str(data, "ticketNumber", false)
		if err != nil {
			return nil, err
		}

		if typ == "ticket.created" {
			ref, _, err := str(data, "callbackRef", false)
			if err != nil {
				return nil, err
			}
			jobID, err := jobByRef(ctx, c.DB, ref)
			if err != nil {
				return nil, err
			}
			if jobID == "" {
				return ignored(fmt.Sprintf("no job '%s'", ref), nil), nil
			}
			if _, err := jobs.LinkExternalRef(ctx, c, jobID, jobs.ExternalRefInput{System: system, ExternalID: ticket,
				Snapshot: jsonObj("status", "open", "dueAt", data["dueAt"], "responses", []any{})}); err != nil {
				return nil, err
			}
			done := []string{}
			if field := cfgStr(config, "ticketField", ""); field != "" {
				job, err := jobs.FetchJob(ctx, c.DB, jobID, nil)
				if err != nil {
					return nil, err
				}
				jt, err := jobs.GetJobType(ctx, c.DB, job.JobType)
				if err != nil {
					return nil, err
				}
				var schema struct {
					Properties map[string]json.RawMessage `json:"properties"`
				}
				_ = json.Unmarshal(jt.CustomFieldSchema, &schema)
				if _, has := schema.Properties[field]; has && job.CustomDataMap()[field] != ticket {
					r, err := attempt(func() error {
						_, e := jobs.UpdateJob(ctx, c, jobID, jobs.Patch{Fields: map[string]any{"customData": map[string]any{field: ticket}}, Order: []string{"customData"}}, nil)
						return e
					})
					if err != nil {
						return nil, err
					}
					if r.ok {
						done = append(done, "recorded "+field)
					}
				}
			}
			title := cfgStr(config, "requestTaskTitle", "Submit 811 locate request")
			tasks, err := jobs.ListTasks(ctx, c.DB, jobID)
			if err != nil {
				return nil, err
			}
			for _, t := range tasks {
				if t.Title == title && (t.Status == "open" || t.Status == "in_progress") {
					if _, err := jobs.UpdateTask(ctx, c, t.ID, map[string]any{"status": "done"}, nil); err != nil {
						return nil, err
					}
					done = append(done, "completed request task")
				}
			}
			return processed(jobID, map[string]any{"action": "ticket_linked", "ticket": ticket, "done": done}), nil
		}

		if typ != "ticket.responded" {
			return ignored(fmt.Sprintf("unhandled message type '%s'", typ), nil), nil
		}
		responses, _ := data["responses"].([]any)
		if len(responses) == 0 {
			return nil, unprocessable("invalid_message", "data.responses must be a non-empty array")
		}
		type answer struct{ utility, status string }
		answers := make([]answer, len(responses))
		for i, x := range responses {
			m, _ := x.(map[string]any)
			a := answer{"unknown", "pending"}
			if v, ok := m["utility"]; ok && v != nil {
				a.utility = jsString(v)
			}
			if v, ok := m["status"]; ok && v != nil {
				a.status = jsString(v)
			}
			answers[i] = a
		}
		conflicts, waiting := []string{}, []string{}
		for _, a := range answers {
			if a.status == "conflict" {
				conflicts = append(conflicts, a.utility)
			}
			if !slices.Contains([]string{"marked", "clear", "conflict"}, a.status) {
				waiting = append(waiting, a.utility)
			}
		}
		status := "complete"
		if len(conflicts) > 0 {
			status = "conflict"
		} else if len(waiting) > 0 {
			status = "waiting"
		}
		respJSON := make([]json.RawMessage, len(answers))
		for i, a := range answers {
			respJSON[i] = jsonObj("utility", a.utility, "status", a.status)
		}
		job, err := jobs.RefreshExternalSnapshot(ctx, c, system, ticket, jsonOrdered{jsonObj("status", status, "dueAt", data["dueAt"], "responses", respJSON)})
		if err != nil {
			return nil, err
		}
		if job == nil {
			return ignored(fmt.Sprintf("ticket %s is not linked to a job", ticket), nil), nil
		}
		if job.StageCategory == "done" || job.StageCategory == "cancelled" {
			return ignored("job is "+job.StageCategory, &job.ID), nil
		}

		if len(conflicts) > 0 {
			title := fmt.Sprintf("Resolve 811 conflict on ticket %s: %s", ticket, strings.Join(conflicts, ", "))
			tasks, err := jobs.ListTasks(ctx, c.DB, job.ID)
			if err != nil {
				return nil, err
			}
			open := false
			for _, t := range tasks {
				if t.Title == title && t.Status != "done" && t.Status != "cancelled" {
					open = true
				}
			}
			if !open {
				if _, err := jobs.CreateTask(ctx, c, job.ID, jobs.CreateTaskInput{Department: cfgStr(config, "conflictDepartment", "locates"), Title: title}); err != nil {
					return nil, err
				}
			}
			return processed(job.ID, map[string]any{"action": "conflict", "conflicts": conflicts}), nil
		}
		if len(waiting) > 0 {
			return processed(job.ID, map[string]any{"action": "waiting", "waitingOn": waiting}), nil
		}

		marks := make([]string, len(answers))
		for i, a := range answers {
			marks[i] = a.utility + " " + a.status
		}
		note := fmt.Sprintf("811 ticket %s: %s", ticket, strings.Join(marks, ", "))
		cleared, err := attempt(func() error {
			_, e := jobs.ClearHolds(ctx, c, job.ID, jobs.ClearHoldsInput{Types: []string{cfgStr(config, "holdType", "locate_pending")}, Note: &note})
			return e
		})
		if err != nil {
			return nil, err
		}
		result := map[string]any{"action": "locates_complete", "holdCleared": cleared.ok}
		if next := cfgStr(config, "readyTransition", ""); next != "" {
			comment := fmt.Sprintf("811 ticket %s complete", ticket)
			var moved *jobs.Row
			r, err := attempt(func() error {
				var e error
				moved, e = jobs.TransitionJob(ctx, c, job.ID, jobs.TransitionInput{Transition: next, Comment: &comment}, nil)
				return e
			})
			if err != nil {
				return nil, err
			}
			if r.ok {
				result["transition"] = map[string]any{"key": next, "to": moved.Stage}
			} else {
				result["transition"] = map[string]any{"key": next, "notTaken": r.message}
			}
		}
		return processed(job.ID, result), nil
	},
}

// jsonOrdered is a snapshot value that is already JSON.
type jsonOrdered struct{ json.RawMessage }

func (j jsonOrdered) MarshalJSON() ([]byte, error) { return j.RawMessage, nil }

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
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	default:
		return "[object Object]"
	}
}

// --- GIS: network features ---------------------------------------------------------

var gis = &Adapter{
	Key:  "gis",
	Name: "GIS network features",
	Description: "Keeps the cached copy of linked GIS features (`gis:<layer>/<featureId>`) current. A retired feature puts an open job on hold, " +
		"because the design it was planned against has changed.",
	Messages: []MessageType{
		{"feature.updated", "data.layer, data.featureId, data.attributes, optional data.geometry."},
		{"feature.retired", "data.layer, data.featureId, optional data.reason: holds open jobs linked to it."},
	},
	ConfigDefaults: json.RawMessage(`{"system":"gis","retiredHoldType":"design_change"}`),
	Handle: func(ctx context.Context, a adapterCtx, typ string, data map[string]any) (*Outcome, error) {
		c, config := a.c, a.config
		system := cfgStr(config, "system", "gis")
		layer, _, err := str(data, "layer", false)
		if err != nil {
			return nil, err
		}
		featureID, _, err := str(data, "featureId", false)
		if err != nil {
			return nil, err
		}
		externalID := layer + "/" + featureID
		if typ == "feature.updated" {
			attrs, err := obj(data, "attributes", true)
			if err != nil {
				return nil, err
			}
			if attrs == nil {
				attrs = map[string]any{}
			}
			job, err := jobs.RefreshExternalSnapshot(ctx, c, system, externalID, jsonOrdered{jsonObj(
				"layer", data["layer"], "attributes", attrs, "geometry", data["geometry"], "retired", false)})
			if err != nil {
				return nil, err
			}
			if job == nil {
				return ignored("no job linked to "+externalID, nil), nil
			}
			return processed(job.ID, map[string]any{"action": "snapshot_refreshed", "feature": externalID}), nil
		}
		if typ != "feature.retired" {
			return ignored(fmt.Sprintf("unhandled message type '%s'", typ), nil), nil
		}
		reason, ok, err := str(data, "reason", true)
		if err != nil {
			return nil, err
		}
		if !ok {
			reason = "retired in GIS"
		}
		job, err := jobs.RefreshExternalSnapshot(ctx, c, system, externalID, jsonOrdered{jsonObj("layer", data["layer"], "retired", true, "reason", reason)})
		if err != nil {
			return nil, err
		}
		if job == nil {
			return ignored("no job linked to "+externalID, nil), nil
		}
		if job.StageCategory == "done" || job.StageCategory == "cancelled" {
			return ignored("job is "+job.StageCategory, &job.ID), nil
		}
		holdType := cfgStr(config, "retiredHoldType", "design_change")
		if slices.Contains(job.OpenHoldTypes, holdType) {
			return processed(job.ID, map[string]any{"action": "already_on_hold"}), nil
		}
		dept := "engineering"
		hreason := fmt.Sprintf("GIS feature %s retired: %s", externalID, reason)
		if _, err := jobs.AddHold(ctx, c, job.ID, jobs.AddHoldInput{Type: holdType, Reason: &hreason, OwnerDepartment: &dept}); err != nil {
			return nil, err
		}
		return processed(job.ID, map[string]any{"action": "hold_added", "holdType": holdType}), nil
	},
}

func jsonUnmarshal(b []byte, v any) bool { return len(b) > 0 && json.Unmarshal(b, v) == nil }
