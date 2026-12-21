package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/alerts"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// AddressLine renders an address object as one line (for messages and feeds).
func AddressLine(raw json.RawMessage) string { return addressLine(raw) }

// addressLine renders an address object as one line, in postal order (jsonb keeps keys sorted, so plain values
// read city-first).
func addressLine(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return ""
	}
	keys := []string{}
	vals := map[string]any{}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return ""
		}
		var v any
		if err := dec.Decode(&v); err != nil {
			return ""
		}
		k := kt.(string)
		if _, dup := vals[k]; !dup {
			keys = append(keys, k)
		}
		vals[k] = v
	}
	order := []string{"line1", "line2", "street", "unit", "city", "state", "postcode", "zip", "country"}
	var sorted []string
	for _, k := range order {
		if _, ok := vals[k]; ok {
			sorted = append(sorted, k)
		}
	}
	for _, k := range keys {
		if !containsStr(order, k) {
			sorted = append(sorted, k)
		}
	}
	var parts []string
	for _, k := range sorted {
		var s string
		switch v := vals[k].(type) {
		case string:
			s = v
		case float64:
			s = strconv.FormatFloat(v, 'f', -1, 64)
		default:
			continue
		}
		if strings.TrimSpace(s) != "" {
			parts = append(parts, s)
		}
	}
	return strings.Join(parts, ", ")
}

// notify resolves a notify action's audience to people and puts the alert in their inbox.
func notify(ctx context.Context, c Ctx, tx pgx.Tx, jobID string, a workflow.Action) error {
	job, err := FetchJob(ctx, tx, jobID, nil)
	if err != nil {
		return err
	}
	message := a.Message
	message = strings.ReplaceAll(message, "{number}", job.Number)
	message = strings.ReplaceAll(message, "{title}", job.Title)
	message = strings.ReplaceAll(message, "{stage}", job.StageName)
	message = strings.ReplaceAll(message, "{address}", addressLine(job.Address))
	var to workflow.NotifyTo
	if a.To != nil {
		to = *a.To
	}
	// One audience rule for workflow alerts and job notes (contractors only hear about their own org's jobs).
	recipients, err := alerts.ResolveAudience(ctx, tx, alerts.Job{ID: job.ID, AssignedOrgID: job.AssignedOrgID},
		alerts.Audience{AssignedCrew: to.AssignedCrew, Departments: to.Departments, Roles: to.Roles}, nil)
	if err != nil {
		return err
	}
	urgent := a.Urgent != nil && *a.Urgent
	if err := alerts.WriteNotifications(ctx, tx, recipients, &jobID, message, urgent); err != nil {
		return err
	}
	var target any
	if a.Target != nil {
		target = *a.Target
	}
	var audience any = map[string]any{}
	if a.To != nil {
		audience = a.To
	}
	return c.emit(ctx, tx, "job.notified", jobID, map[string]any{
		"message": message, "urgent": urgent, "audience": audience, "recipients": len(recipients), "target": target, "job": View(job),
	})
}

func hoursFromNow(h *float64) *time.Time {
	if h == nil || *h == 0 {
		return nil
	}
	t := time.Now().Add(time.Duration(*h * float64(time.Hour)))
	return &t
}

// runActions runs a transition's (or a new job's) side effects, in order.
func runActions(ctx context.Context, c Ctx, tx pgx.Tx, jobID, stage string, actions []workflow.Action) error {
	creator := "workflow:" + c.Principal.ClientID
	for _, a := range actions {
		switch a.Type {
		case "createChildJobs":
			if err := spawnChildren(ctx, c, tx, jobID, a.Jobs); err != nil {
				return err
			}
		case "createTask":
			task, err := scanTask(tx.QueryRow(ctx, `INSERT INTO tasks (id, job_id, department, title, description, status, due_at, stage, created_by)
           VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8) RETURNING `+taskColumns,
				ids.New("tsk"), jobID, a.Department, a.Title, a.Description, hoursFromNow(a.DueInHours), stage, creator))
			if err != nil {
				return err
			}
			if err := c.emit(ctx, tx, "task.created", jobID, map[string]any{"task": ViewOfTask(task)}); err != nil {
				return err
			}
		case "addHold":
			hold, err := scanHold(tx.QueryRow(ctx, `INSERT INTO holds (id, job_id, type, reason, owner_department, expected_clear_at, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+holdColumns,
				ids.New("hld"), jobID, a.HoldType, a.Reason, a.OwnerDepartment, hoursFromNow(a.ExpectedClearInHours), creator))
			if err != nil {
				return err
			}
			if err := c.emit(ctx, tx, "hold.added", jobID, map[string]any{"hold": ViewOfHold(hold)}); err != nil {
				return err
			}
		case "clearHolds":
			var types any
			if a.HoldTypes != nil {
				types = a.HoldTypes
			}
			note := "cleared by workflow"
			if a.Note != nil {
				note = *a.Note
			}
			rows, err := tx.Query(ctx, `UPDATE holds SET cleared_at = now(), cleared_by = $3, clear_note = $4
           WHERE job_id = $1 AND cleared_at IS NULL AND ($2::text[] IS NULL OR type = ANY($2)) RETURNING `+holdColumns,
				jobID, types, c.Principal.ClientID, note)
			if err != nil {
				return err
			}
			cleared, err := collectHolds(rows)
			if err != nil {
				return err
			}
			for _, h := range cleared {
				if err := c.emit(ctx, tx, "hold.cleared", jobID, map[string]any{"hold": ViewOfHold(h)}); err != nil {
					return err
				}
			}
		case "send":
			current, err := FetchJob(ctx, tx, jobID, nil)
			if err != nil {
				return err
			}
			var target, note any
			if a.Target != nil {
				target = *a.Target
			}
			if a.Note != nil {
				note = *a.Note
			}
			if err := c.emit(ctx, tx, "job.sent", jobID, map[string]any{"target": target, "note": note, "job": View(current)}); err != nil {
				return err
			}
		case "notify":
			if err := notify(ctx, c, tx, jobID, a); err != nil {
				return err
			}
		case "cancelOpenTasks":
			rows, err := tx.Query(ctx, `UPDATE tasks SET status = 'cancelled', version = version + 1, updated_at = now()
           WHERE job_id = $1 AND status IN ('open', 'in_progress') RETURNING `+taskColumns, jobID)
			if err != nil {
				return err
			}
			cancelled, err := collectTasks(rows)
			if err != nil {
				return err
			}
			for _, t := range cancelled {
				if err := c.emit(ctx, tx, "task.updated", jobID, map[string]any{"task": ViewOfTask(t), "changes": map[string]any{"status": map[string]any{"to": "cancelled"}}}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// spawnChildren creates the children named by a createChildJobs action. Children inherit the parent's location,
// address, priority and org; a child that already exists for this parent (same key) is reused, so the action is
// safe to re-run.
func spawnChildren(ctx context.Context, c Ctx, tx pgx.Tx, parentID string, specs []workflow.ChildSpec) error {
	parent, err := FetchJob(ctx, tx, parentID, nil)
	if err != nil {
		return err
	}
	idsByKey := map[string]string{}
	for _, spec := range specs {
		var childID string
		err := tx.QueryRow(ctx, "SELECT id FROM jobs WHERE parent_id = $1 AND spawn_key = $2", parentID, spec.Key).Scan(&childID)
		if err != nil && !db.IsNoRows(err) {
			return err
		}
		if childID == "" {
			priority := parent.Priority
			if spec.Priority != nil {
				priority = *spec.Priority
			}
			title := spec.Title + " – " + parent.Title
			child, err := createJobTx(ctx, c, tx, CreateInput{
				JobType: spec.JobType, Title: title, Priority: &priority, Location: parent.Location, Address: parent.Address,
				ParentID: &parentID, AssignedOrgID: parent.AssignedOrgID,
			}, createOpts{spawnKey: spec.Key, skipOrgCheck: true})
			if err != nil {
				return err
			}
			childID = child.ID
		}
		idsByKey[spec.Key] = childID
		for _, dep := range spec.DependsOn {
			depID := idsByKey[dep]
			tag, err := tx.Exec(ctx, `INSERT INTO job_dependencies (job_id, depends_on_id, created_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
				childID, depID, "workflow:"+c.Principal.ClientID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() > 0 {
				if err := c.emit(ctx, tx, "job.dependency_added", childID, map[string]any{"jobId": childID, "dependsOnId": depID}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// announceUnblocked tells every job that was waiting only on a job that just finished (and other finished jobs)
// that it can proceed.
func announceUnblocked(ctx context.Context, c Ctx, tx pgx.Tx, finishedJobID string) error {
	rows, err := tx.Query(ctx, `SELECT d.job_id FROM job_dependencies d JOIN jobs j ON j.id = d.job_id
     WHERE d.depends_on_id = $1 AND j.stage_category IN ('open', 'active')
       AND NOT EXISTS (SELECT 1 FROM job_dependencies d2 JOIN jobs b ON b.id = d2.depends_on_id
                       WHERE d2.job_id = d.job_id AND b.stage_category <> 'done')`, finishedJobID)
	if err != nil {
		return err
	}
	waiting, err := collectStringRows(rows)
	if err != nil {
		return err
	}
	for _, id := range waiting {
		job, err := FetchJob(ctx, tx, id, nil)
		if err != nil {
			return err
		}
		if err := c.emit(ctx, tx, "job.dependencies_met", id, map[string]any{"job": View(job), "completedJobId": finishedJobID}); err != nil {
			return err
		}
	}
	return nil
}
