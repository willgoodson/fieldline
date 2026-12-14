// Package seed loads the fiber utility starter configuration (seed/fiber.json, shared with src/seed/fiber.ts).
package seed

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/workflow"
	seeddata "github.com/willgoodson/fieldline/seed"
)

type fiberSeed struct {
	Departments []struct {
		Key  string `json:"key"`
		Name string `json:"name"`
	} `json:"departments"`
	Workflows map[string]struct {
		Name       string          `json:"name"`
		Definition json.RawMessage `json:"definition"`
	} `json:"workflows"`
	CustomFieldSchemas map[string]json.RawMessage `json:"customFieldSchemas"`
	JobTypes           []struct {
		Key      string `json:"key"`
		Name     string `json:"name"`
		Workflow string `json:"workflow"`
		Schema   string `json:"schema"`
		Priority string `json:"priority"`
	} `json:"jobTypes"`
	UsageCodes []struct {
		Code string `json:"code"`
		Kind string `json:"kind"`
		Name string `json:"name"`
		Unit string `json:"unit"`
	} `json:"usageCodes"`
	FormTemplates []struct {
		Key         string          `json:"key"`
		Name        string          `json:"name"`
		Description string          `json:"description"`
		JobTypes    []string        `json:"jobTypes"`
		Schema      json.RawMessage `json:"schema"`
		UI          json.RawMessage `json:"ui"`
	} `json:"formTemplates"`
}

var systemActor = httpx.Actor{ClientID: "system", Name: "seed", Role: "admin"}

// sameJSON compares two JSON documents by value (key order and spacing ignored), like isDeepStrictEqual on parsed JSON.
func sameJSON(a, b []byte) bool {
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return false
	}
	return reflect.DeepEqual(x, y)
}

// Fiber seeds the starter configuration in one transaction. Idempotent: it only inserts what is missing and never
// overwrites admin changes. With upgradeWorkflows, a seeded workflow (or form) whose seed definition differs from
// its latest version is published as a new version (existing jobs keep theirs).
func Fiber(ctx context.Context, pool *db.Pool, log func(string), upgradeWorkflows bool) error {
	return db.WithTx(ctx, pool, func(tx pgx.Tx) error { return FiberTx(ctx, tx, log, upgradeWorkflows) })
}

// FiberTx is Fiber inside the caller's transaction (first-run setup loads the starter set together with the admin).
func FiberTx(ctx context.Context, tx pgx.Tx, log func(string), upgradeWorkflows bool) error {
	if log == nil {
		log = func(string) {}
	}
	var s fiberSeed
	if err := json.Unmarshal(seeddata.FiberJSON, &s); err != nil {
		return fmt.Errorf("seed/fiber.json: %w", err)
	}
	for _, d := range s.Departments {
		if _, err := tx.Exec(ctx, "INSERT INTO departments (key, name) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", d.Key, d.Name); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO orgs (id, key, name, kind) VALUES ($1, 'utility', 'Utility (internal)', 'internal') ON CONFLICT (key) DO NOTHING`,
		ids.New("org")); err != nil {
		return err
	}
	for _, jt := range s.JobTypes {
		wf, ok := s.Workflows[jt.Workflow]
		if !ok {
			return fmt.Errorf("job type %s: unknown workflow %s", jt.Key, jt.Workflow)
		}
		latest, err := workflow.LatestPublished(ctx, tx, jt.Workflow)
		if err != nil {
			return err
		}
		if latest == nil || (upgradeWorkflows && !sameJSON(wf.Definition, latest.Definition)) {
			if _, err := workflow.SaveDraft(ctx, tx, jt.Workflow, wf.Name, wf.Definition); err != nil {
				return err
			}
			published, err := workflow.PublishDraft(ctx, tx, jt.Workflow, systemActor, "")
			if err != nil {
				return err
			}
			log(fmt.Sprintf("published workflow %s v%d", jt.Workflow, published.Version))
		}
		schema, ok := s.CustomFieldSchemas[jt.Schema]
		if !ok {
			return fmt.Errorf("job type %s: unknown schema %s", jt.Key, jt.Schema)
		}
		tag, err := tx.Exec(ctx, `INSERT INTO job_types (key, name, workflow_key, custom_field_schema, default_priority)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key) DO NOTHING`, jt.Key, jt.Name, jt.Workflow, string(schema), jt.Priority)
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			log("created job type " + jt.Key)
		}
	}
	for _, c := range s.UsageCodes {
		tag, err := tx.Exec(ctx, "INSERT INTO usage_codes (code, kind, name, unit) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING", c.Code, c.Kind, c.Name, c.Unit)
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			log("created usage code " + c.Code)
		}
	}
	for _, f := range s.FormTemplates {
		jobTypes := f.JobTypes
		if jobTypes == nil {
			jobTypes = []string{}
		}
		if upgradeWorkflows {
			var version int
			var latestTypes []string
			var latestSchema []byte
			err := tx.QueryRow(ctx, "SELECT version, job_types, schema FROM form_templates WHERE key = $1 ORDER BY version DESC LIMIT 1", f.Key).
				Scan(&version, &latestTypes, &latestSchema)
			if err != nil && !db.IsNoRows(err) {
				return err
			}
			if err == nil && (!sameStrings(latestTypes, jobTypes) || !sameJSON(latestSchema, f.Schema)) {
				if _, err := tx.Exec(ctx, `INSERT INTO form_templates (id, key, version, name, description, job_types, schema, ui, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'system')`,
					ids.New("frm"), f.Key, version+1, f.Name, f.Description, jobTypes, string(f.Schema), string(f.UI)); err != nil {
					return err
				}
				log(fmt.Sprintf("published form %s v%d", f.Key, version+1))
				continue
			}
		}
		tag, err := tx.Exec(ctx, `INSERT INTO form_templates (id, key, version, name, description, job_types, schema, ui, created_by)
         SELECT $1, $2, 1, $3, $4, $5, $6, $7, 'system'
         WHERE NOT EXISTS (SELECT 1 FROM form_templates WHERE key = $2)`,
			ids.New("frm"), f.Key, f.Name, f.Description, jobTypes, string(f.Schema), string(f.UI))
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			log("created form " + f.Key + " v1")
		}
	}
	return nil
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
