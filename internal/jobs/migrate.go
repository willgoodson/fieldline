package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/sla"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// MigrationRequest is the body of POST /workflows/{key}/migrations.
type MigrationRequest struct {
	FromVersion int `json:"fromVersion"`
	// ToVersion defaults to the latest published version.
	ToVersion *int `json:"toVersion"`
	// StageMap maps old stage key to new stage key. Stages not listed keep their key, if the new version has it.
	StageMap map[string]string `json:"stageMap"`
	// JobIDs limits the move to these jobs; default is every open or active job on FromVersion.
	JobIDs []string `json:"jobIds"`
	// StageOrder is the order of StageMap's keys as JavaScript's Object.entries would give them for the request body
	// (integer-like keys ascending, then the rest in request order); set by the route.
	StageOrder []string `json:"-"`
	// DryRun reports what would happen and changes nothing.
	DryRun bool `json:"dryRun"`
}

// MigrationItem is one job in a migration result.
type MigrationItem struct {
	JobID     string  `json:"jobId"`
	Number    string  `json:"number"`
	FromStage string  `json:"fromStage"`
	ToStage   *string `json:"toStage"`
	OK        bool    `json:"ok"`
	Error     *string `json:"error,omitempty"`
}

// MigrationSummary counts the jobs of a migration.
type MigrationSummary struct {
	Jobs    int `json:"jobs"`
	Movable int `json:"movable"`
	Failed  int `json:"failed"`
}

// MigrationResult is the body of the migration response.
type MigrationResult struct {
	DryRun      bool             `json:"dryRun"`
	Applied     bool             `json:"applied"`
	FromVersion int              `json:"fromVersion"`
	ToVersion   int              `json:"toVersion"`
	Summary     MigrationSummary `json:"summary"`
	Items       []MigrationItem  `json:"items"`
}

const maxMigrateJobs = 1000

// MigrateJobs moves jobs from one published version of a workflow to another. Jobs are otherwise pinned to the
// version they were created under; this is the one deliberate exception, for when an admin wants in-flight work
// on new rules. Every job is checked first; nothing moves if any mapping is wrong, unless the caller narrows
// JobIDs to the ones that can move.
func MigrateJobs(ctx context.Context, pool db.TxBeginner, key string, req MigrationRequest, actor httpx.Actor, requestID string) (*MigrationResult, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*MigrationResult, error) {
		from, err := workflow.GetVersion(ctx, tx, key, req.FromVersion)
		if err != nil {
			return nil, err
		}
		if from == nil || from.Status == "draft" {
			return nil, httpx.NotFound(fmt.Sprintf("Published version %d of workflow '%s'", req.FromVersion, key))
		}
		var to *workflow.Row
		if req.ToVersion != nil {
			to, err = workflow.GetVersion(ctx, tx, key, *req.ToVersion)
		} else {
			to, err = workflow.LatestPublished(ctx, tx, key)
		}
		if err != nil {
			return nil, err
		}
		if to == nil || to.Status == "draft" {
			return nil, httpx.NotFound(fmt.Sprintf("Published target version of workflow '%s'", key))
		}
		if to.ID == from.ID {
			return nil, httpx.BadRequest("same_version", "fromVersion and toVersion are the same")
		}
		fromDef, err := from.Def()
		if err != nil {
			return nil, err
		}
		toDef, err := to.Def()
		if err != nil {
			return nil, err
		}
		fromStages := map[string]bool{}
		for _, s := range fromDef.Stages {
			fromStages[s.Key] = true
		}
		toStages := map[string]*workflow.Stage{}
		for i := range toDef.Stages {
			toStages[toDef.Stages[i].Key] = &toDef.Stages[i]
		}
		var mapProblems []string
		mapKeys := make([]string, 0, len(req.StageMap))
		for _, a := range req.StageOrder {
			if _, ok := req.StageMap[a]; ok {
				mapKeys = append(mapKeys, a)
			}
		}
		if len(mapKeys) != len(req.StageMap) { // no body order known: fall back to sorted keys
			mapKeys = mapKeys[:0]
			for a := range req.StageMap {
				mapKeys = append(mapKeys, a)
			}
			sort.Strings(mapKeys)
		}
		for _, a := range mapKeys {
			b := req.StageMap[a]
			if !fromStages[a] {
				mapProblems = append(mapProblems, fmt.Sprintf("'%s' is not a stage in v%d", a, from.Version))
			}
			target := toStages[b]
			if target == nil {
				mapProblems = append(mapProblems, fmt.Sprintf("'%s' is not a stage in v%d", b, to.Version))
			} else if workflow.IsTerminal(target.Category) {
				mapProblems = append(mapProblems, fmt.Sprintf("cannot map into '%s': it is a %s stage", b, target.Category))
			}
		}
		if len(mapProblems) > 0 {
			return nil, httpx.Unprocessable("invalid_stage_map", "stageMap is invalid", map[string]any{"problems": mapProblems})
		}

		var jobIDs any
		if req.JobIDs != nil {
			jobIDs = req.JobIDs
		}
		rows, err := tx.Query(ctx, fmt.Sprintf(`SELECT id, number, stage FROM jobs WHERE workflow_id = $1 AND stage_category IN ('open', 'active')
         AND ($2::text[] IS NULL OR id = ANY($2)) ORDER BY number LIMIT %d FOR UPDATE`, maxMigrateJobs+1), from.ID, jobIDs)
		if err != nil {
			return nil, err
		}
		type jobRef struct{ id, number, stage string }
		var jobs []jobRef
		for rows.Next() {
			var j jobRef
			if err := rows.Scan(&j.id, &j.number, &j.stage); err != nil {
				rows.Close()
				return nil, err
			}
			jobs = append(jobs, j)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if len(jobs) > maxMigrateJobs {
			return nil, httpx.Unprocessable("too_many_jobs", fmt.Sprintf("migrate at most %d jobs per call; pass jobIds to batch", maxMigrateJobs))
		}

		items := make([]MigrationItem, len(jobs))
		failed := 0
		for i, j := range jobs {
			var target *string
			if t, ok := req.StageMap[j.stage]; ok {
				target = &t
			} else if toStages[j.stage] != nil {
				t := j.stage
				target = &t
			}
			if target != nil {
				items[i] = MigrationItem{JobID: j.id, Number: j.number, FromStage: j.stage, ToStage: target, OK: true}
			} else {
				msg := fmt.Sprintf("stage '%s' does not exist in v%d; add it to stageMap", j.stage, to.Version)
				items[i] = MigrationItem{JobID: j.id, Number: j.number, FromStage: j.stage, OK: false, Error: &msg}
				failed++
			}
		}
		result := &MigrationResult{DryRun: req.DryRun, FromVersion: from.Version, ToVersion: to.Version, Items: items,
			Summary: MigrationSummary{Jobs: len(items), Movable: len(items) - failed, Failed: failed}}
		if items == nil {
			result.Items = []MigrationItem{}
		}
		if req.DryRun || failed > 0 || len(items) == 0 {
			return result, nil
		}

		for _, item := range items {
			stage := toStages[*item.ToStage]
			moved := *item.ToStage != item.FromStage
			if moved {
				if err := sla.CloseStint(ctx, tx, item.JobID, nil); err != nil {
					return nil, err
				}
			}
			var due *time.Time
			if stage.SLAHours != nil && *stage.SLAHours > 0 {
				t := time.Now().Add(time.Duration(*stage.SLAHours * float64(time.Hour)))
				due = &t
			}
			if _, err := tx.Exec(ctx, `UPDATE jobs SET workflow_id = $2, stage = $3, stage_category = $4, department = $5,
                stage_entered_at = CASE WHEN $6 THEN now() ELSE stage_entered_at END,
                sla_due_at = CASE WHEN $6 THEN $7::timestamptz ELSE sla_due_at END,
                version = version + 1, updated_at = now()
         WHERE id = $1`, item.JobID, to.ID, stage.Key, stage.Category, stage.Department, moved, due); err != nil {
				return nil, err
			}
			if moved {
				if err := sla.OpenStint(ctx, tx, item.JobID, nil); err != nil {
					return nil, err
				}
				if err := sla.SyncPause(ctx, tx, item.JobID); err != nil {
					return nil, err
				}
			} else if _, err := tx.Exec(ctx, "UPDATE job_stage_history SET workflow_id = $2 WHERE job_id = $1 AND exited_at IS NULL", item.JobID, to.ID); err != nil {
				return nil, err
			}
			job, err := FetchJob(ctx, tx, item.JobID, nil)
			if err != nil {
				return nil, err
			}
			data := map[string]any{
				"job":      View(job),
				"workflow": map[string]any{"key": key, "fromVersion": from.Version, "toVersion": to.Version},
				"from":     item.FromStage, "to": item.ToStage,
			}
			if _, err := events.Emit(ctx, tx, events.New{Type: "job.workflow_migrated", JobID: item.JobID, Actor: actor, RequestID: requestID, Data: data}); err != nil {
				return nil, err
			}
			if moved {
				d2 := map[string]any{}
				for k, v := range data {
					d2[k] = v
				}
				d2["transition"] = nil
				d2["comment"] = fmt.Sprintf("workflow migration v%d → v%d", from.Version, to.Version)
				d2["input"] = map[string]any{}
				if _, err := events.Emit(ctx, tx, events.New{Type: "job.stage_changed", JobID: item.JobID, Actor: actor, RequestID: requestID, Data: d2}); err != nil {
					return nil, err
				}
			}
		}
		result.Applied = true
		return result, nil
	})
}

// StageMapOrder returns the keys of the body's stageMap in the order JavaScript's Object.entries enumerates them:
// array-index keys ascending first, then the others in request order.
func StageMapOrder(rawBody []byte) []string {
	var top map[string]json.RawMessage
	if json.Unmarshal(rawBody, &top) != nil || top["stageMap"] == nil {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(top["stageMap"]))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil
	}
	type idxKey struct {
		n uint64
		k string
	}
	var idx []idxKey
	var rest []string
	seen := map[string]bool{}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			break
		}
		var skip json.RawMessage
		if dec.Decode(&skip) != nil {
			break
		}
		k, _ := kt.(string)
		if seen[k] {
			continue
		}
		seen[k] = true
		if n, err := strconv.ParseUint(k, 10, 32); err == nil && strconv.FormatUint(n, 10) == k && n < 4294967295 {
			idx = append(idx, idxKey{n, k})
		} else {
			rest = append(rest, k)
		}
	}
	sort.Slice(idx, func(i, j int) bool { return idx[i].n < idx[j].n })
	out := make([]string, 0, len(idx)+len(rest))
	for _, x := range idx {
		out = append(out, x.k)
	}
	return append(out, rest...)
}
