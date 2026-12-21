package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/mergepatch"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// ImportMaxRows is the most rows one POST /jobs/import takes. Bigger files are sent in chunks.
const ImportMaxRows = 200

// ImportRow is one row of a job import: a job keyed by its external ref, or an existing job by its number (then an
// external ref on the row is linked to it). A field that is absent is left alone on an existing job; address parts and
// customData are merged into what the job has.
type ImportRow struct {
	Number      string          `json:"number"`
	System      string          `json:"system"`
	ExternalID  string          `json:"externalId"`
	JobType     string          `json:"jobType"`
	Title       *string         `json:"title"`
	Description *string         `json:"description"`
	Priority    *string         `json:"priority"`
	Address     json.RawMessage `json:"address"`
	Location    json.RawMessage `json:"location"`
	CustomData  map[string]any  `json:"customData"`
}

// ImportInput is the body of POST /jobs/import.
type ImportInput struct {
	DryRun bool        `json:"dryRun"`
	Rows   []ImportRow `json:"rows"`
}

// ImportProblem says what is wrong with a row.
type ImportProblem struct {
	Code     string           `json:"code"`
	Title    string           `json:"title"`
	Problems []map[string]any `json:"problems,omitempty"`
}

// ImportResult is what happened to one row (or would happen, on a dry run).
type ImportResult struct {
	Row    int            `json:"row"`
	Status string         `json:"status"` // created, updated, unchanged, failed
	JobID  *string        `json:"jobId"`
	Number *string        `json:"number"`
	Error  *ImportProblem `json:"error,omitempty"`
}

// ImportOutcome is the response of POST /jobs/import.
type ImportOutcome struct {
	DryRun  bool           `json:"dryRun"`
	Summary map[string]int `json:"summary"`
	Results []ImportResult `json:"results"`
}

var (
	importSystemRe  = regexp.MustCompile(`^[a-z][a-z0-9_-]*$`)
	importJobTypeRe = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
	errRollback     = errors.New("dry run")
)

// ImportJobs creates or updates jobs from rows, each keyed by an external ref, so running the same file twice
// changes nothing the second time. Every row is its own transaction: a bad row fails alone. On a dry run every row
// is rolled back, and the results say what would have happened.
func ImportJobs(ctx context.Context, c Ctx, in ImportInput) (*ImportOutcome, error) {
	if len(in.Rows) > ImportMaxRows {
		return nil, httpx.BadRequest("too_many_rows", fmt.Sprintf("send at most %d rows at a time", ImportMaxRows))
	}
	out := &ImportOutcome{DryRun: in.DryRun, Summary: map[string]int{"created": 0, "updated": 0, "unchanged": 0, "failed": 0}, Results: []ImportResult{}}
	seen := map[string]int{}
	for i, row := range in.Rows {
		res := ImportResult{Row: i, Status: "failed"}
		key, what := strings.TrimSpace(row.System)+"\x00"+strings.TrimSpace(row.ExternalID), "external ref"
		if n := strings.TrimSpace(row.Number); n != "" {
			key, what = "#"+strings.ToUpper(n), "job number"
		}
		if first, dup := seen[key]; dup {
			res.Error = &ImportProblem{Code: "duplicate_row", Title: fmt.Sprintf("the same %s is on row %d already", what, first+1)}
		} else {
			seen[key] = i
			job, status, err := importRow(ctx, c, row, in.DryRun)
			if err != nil {
				var he *httpx.Error
				if !errors.As(err, &he) {
					return nil, err
				}
				res.Error = importProblem(he)
			} else {
				res.Status = status
				id := job.ID
				res.JobID = &id
				if !strings.HasPrefix(job.Number, "JOB-PREVIEW-") {
					n := job.Number
					res.Number = &n
				}
			}
		}
		if res.Status == "created" && in.DryRun {
			res.JobID = nil // a preview job is never kept
		}
		out.Summary[res.Status]++
		out.Results = append(out.Results, res)
	}
	return out, nil
}

func importProblem(he *httpx.Error) *ImportProblem {
	p := &ImportProblem{Code: he.Code, Title: he.Title}
	if he.Detail != "" {
		p.Title += ": " + he.Detail
	}
	if list, ok := he.Details["problems"]; ok {
		b, _ := json.Marshal(list)
		_ = json.Unmarshal(b, &p.Problems)
	}
	return p
}

// importRow validates a row, then upserts it (in a transaction that is rolled back on a dry run).
func importRow(ctx context.Context, c Ctx, row ImportRow, dryRun bool) (*Row, string, error) {
	system, externalID, number := strings.TrimSpace(row.System), strings.TrimSpace(row.ExternalID), strings.ToUpper(strings.TrimSpace(row.Number))
	hasRef := system != "" || externalID != ""
	if number == "" && !hasRef {
		return nil, "", httpx.Unprocessable("invalid_row", "the row has no job number and no external id")
	}
	if hasRef {
		if !importSystemRe.MatchString(system) {
			return nil, "", httpx.Unprocessable("invalid_row", "the external system must be lower case letters, digits, '-' or '_', starting with a letter")
		}
		if externalID == "" {
			return nil, "", httpx.Unprocessable("invalid_row", "the external id is empty")
		}
	}
	if row.Title != nil && (strings.TrimSpace(*row.Title) == "" || len([]rune(*row.Title)) > 300) {
		return nil, "", httpx.Unprocessable("invalid_row", "the title must be 1 to 300 characters")
	}
	if row.Description != nil && len([]rune(*row.Description)) > 10000 {
		return nil, "", httpx.Unprocessable("invalid_row", "the description is longer than 10000 characters")
	}
	if row.Priority != nil {
		switch *row.Priority {
		case "emergency", "high", "normal", "low":
		default:
			return nil, "", httpx.Unprocessable("invalid_row", fmt.Sprintf("priority '%s' is not one of emergency, high, normal, low", *row.Priority))
		}
	}
	if !rawIsNull(row.Address) {
		var a map[string]any
		if err := json.Unmarshal(row.Address, &a); err != nil {
			return nil, "", httpx.Unprocessable("invalid_row", "the address must be an object")
		}
		b, _ := json.Marshal(canonicalAddress(a))
		row.Address = b
	}
	if !rawIsNull(row.Location) {
		var g any
		_ = json.Unmarshal(row.Location, &g)
		if err := importLocationError(g); err != nil {
			return nil, "", err
		}
	}

	run := func(tx pgx.Tx) (*Row, string, error) {
		jobType := strings.TrimSpace(row.JobType)
		var existingID string
		var err error
		if number != "" {
			// By number: only an existing job the caller can see; an import never makes up a number.
			if err := tx.QueryRow(ctx, "SELECT id FROM jobs WHERE number = $1", number).Scan(&existingID); err != nil && !db.IsNoRows(err) {
				return nil, "", err
			}
			if existingID != "" {
				if _, err := FetchJob(ctx, tx, existingID, c.Principal); err != nil {
					existingID = ""
				}
			}
			if existingID == "" {
				return nil, "", httpx.Unprocessable("invalid_row", fmt.Sprintf("there is no job %s", number))
			}
		} else if existingID, err = FindJobIDByExternalRef(ctx, tx, system, externalID); err != nil {
			return nil, "", err
		}
		var before *Row
		if existingID != "" {
			if before, err = FetchJob(ctx, tx, existingID, c.Principal); err != nil {
				return nil, "", err
			}
			if jobType == "" {
				jobType = before.JobType
			} else if number != "" && jobType != before.JobType {
				return nil, "", httpx.Unprocessable("invalid_row", fmt.Sprintf("%s is a '%s' job, not '%s'; the job type of an existing job cannot change", number, before.JobType, jobType))
			}
		} else {
			if jobType == "" {
				return nil, "", httpx.Unprocessable("invalid_row", "a job type is needed to create a job")
			}
			if row.Title == nil {
				return nil, "", httpx.Unprocessable("invalid_row", "a title is needed to create a job")
			}
		}
		if !importJobTypeRe.MatchString(jobType) {
			return nil, "", httpx.Unprocessable("invalid_row", fmt.Sprintf("'%s' is not a job type key", jobType))
		}
		jt, err := GetJobType(ctx, tx, jobType)
		if err != nil {
			var he *httpx.Error
			if errors.As(err, &he) && he.Status == http.StatusNotFound {
				all, lerr := ListJobTypes(ctx, tx)
				if lerr != nil {
					return nil, "", lerr
				}
				return nil, "", httpx.Unprocessable("invalid_row", unknownJobTypeMessage(jobType, all))
			}
			return nil, "", err
		}
		body := CreateInput{JobType: jobType, Description: row.Description, Priority: row.Priority, Address: row.Address, Location: row.Location}
		if row.Title != nil {
			body.Title = strings.TrimSpace(*row.Title)
		}
		fields := Patch{Fields: map[string]any{}}
		add := func(k string, v any) { fields.Fields[k] = v; fields.Order = append(fields.Order, k) }
		if row.Title != nil {
			add("title", body.Title)
		}
		if row.Description != nil {
			add("description", *row.Description)
		}
		if row.Priority != nil {
			add("priority", *row.Priority)
		}
		if !rawIsNull(row.Address) {
			// Address parts are merged, so a file with only some of the parts keeps the rest.
			var parts map[string]any
			_ = json.Unmarshal(row.Address, &parts)
			if before != nil && !rawIsNull(before.Address) {
				var current map[string]any
				_ = json.Unmarshal(before.Address, &current)
				parts = mergepatch.Apply(canonicalAddress(current), parts)
			}
			add("address", parts)
		}
		if !rawIsNull(row.Location) {
			var v any
			_ = json.Unmarshal(row.Location, &v)
			add("location", v)
		}
		if len(row.CustomData) > 0 {
			cd := CoerceCustomData(jt.CustomFieldSchema, row.CustomData)
			body.CustomData = cd
			add("customData", cd)
		}
		if before != nil && workflow.IsTerminal(before.StageCategory) {
			// A finished job cannot be edited, but importing the same file again must still work: drop what
			// would not change, and only fail when something would.
			fields = withoutUnchanged(before, fields)
		}
		if number != "" {
			return importByNumber(ctx, c, tx, before, system, externalID, fields)
		}
		opts := createOpts{preview: dryRun}
		res, err := upsertIn(ctx, c, tx, system, externalID, body, fields, nil, opts)
		if err != nil {
			return nil, "", err
		}
		switch {
		case res.Created:
			return res.Job, "created", nil
		case before != nil && res.Job.Version == before.Version:
			return res.Job, "unchanged", nil
		default:
			return res.Job, "updated", nil
		}
	}

	var job *Row
	var status string
	err := db.WithTx(ctx, c.DB, func(tx pgx.Tx) error {
		var err error
		if job, status, err = run(tx); err != nil {
			return err
		}
		if dryRun {
			return errRollback
		}
		return nil
	})
	if err != nil && !errors.Is(err, errRollback) {
		return nil, "", err
	}
	return job, status, nil
}

// importByNumber updates an existing job found by its number, and links the row's external ref to it when there is one.
func importByNumber(ctx context.Context, c Ctx, tx pgx.Tx, before *Row, system, externalID string, fields Patch) (*Row, string, error) {
	linked := false
	if externalID != "" {
		owner, err := FindJobIDByExternalRef(ctx, tx, system, externalID)
		if err != nil {
			return nil, "", err
		}
		if owner != "" && owner != before.ID {
			return nil, "", httpx.Conflict("external_ref_taken", fmt.Sprintf("%s:%s is already linked to another job", system, externalID))
		}
		if owner == "" {
			if err := insertExternalRef(ctx, tx, before.ID, ExternalRefInput{System: system, ExternalID: externalID}); err != nil {
				return nil, "", err
			}
			linked = true
		}
	}
	job := before
	if len(fields.Order) > 0 {
		var err error
		if job, err = updateJobTx(ctx, c, tx, before.ID, fields, nil); err != nil {
			return nil, "", err
		}
	}
	if linked {
		if len(fields.Order) == 0 {
			if err := bumpVersion(ctx, tx, before.ID); err != nil {
				return nil, "", err
			}
		}
		var err error
		if job, err = FetchJob(ctx, tx, before.ID, nil); err != nil {
			return nil, "", err
		}
		if err := c.emit(ctx, tx, "job.external_ref_linked", before.ID, map[string]any{"job": View(job), "externalRef": map[string]any{"system": system, "externalId": externalID}}); err != nil {
			return nil, "", err
		}
	}
	if job.Version == before.Version {
		return job, "unchanged", nil
	}
	return job, "updated", nil
}

// withoutUnchanged drops the fields of a patch that already have the job's values.
func withoutUnchanged(job *Row, p Patch) Patch {
	current := map[string]any{"title": job.Title, "description": job.Description, "priority": job.Priority,
		"address": job.Address, "location": job.Location}
	out := Patch{Fields: map[string]any{}}
	for _, k := range p.Order {
		v := p.Fields[k]
		if k == "customData" {
			cd, _ := v.(map[string]any)
			if jsonEqual(mergepatch.Apply(job.CustomDataMap(), cd), job.CustomDataMap()) {
				continue
			}
		} else if jsonEqual(current[k], v) {
			continue
		}
		out.Fields[k] = v
		out.Order = append(out.Order, k)
	}
	return out
}

// CoerceCustomData turns text cells into the types the job type's custom field schema asks for: numbers, booleans
// (true/false, yes/no, 1/0) and JSON arrays or objects. Text an array of strings is given becomes one item per
// comma. A value that does not convert is left as it was, for the schema check to explain.
func CoerceCustomData(schema json.RawMessage, data map[string]any) map[string]any {
	var s struct {
		Properties map[string]struct {
			Type  any `json:"type"`
			Items *struct {
				Type any `json:"type"`
			} `json:"items"`
		} `json:"properties"`
	}
	_ = json.Unmarshal(schema, &s)
	out := make(map[string]any, len(data))
	for k, v := range data {
		out[k] = v
		str, ok := v.(string)
		prop, known := s.Properties[k]
		if !ok || !known {
			continue
		}
		str = strings.TrimSpace(str)
		switch schemaType(prop.Type) {
		case "number", "integer":
			if f, err := strconv.ParseFloat(str, 64); err == nil && !math.IsInf(f, 0) && !math.IsNaN(f) {
				out[k] = f
			}
		case "boolean":
			switch strings.ToLower(str) {
			case "true", "yes", "y", "1":
				out[k] = true
			case "false", "no", "n", "0":
				out[k] = false
			}
		case "object":
			var m map[string]any
			if json.Unmarshal([]byte(str), &m) == nil {
				out[k] = m
			}
		case "array":
			var a []any
			if json.Unmarshal([]byte(str), &a) == nil {
				out[k] = a
			} else if prop.Items == nil || schemaType(prop.Items.Type) == "string" {
				items := []any{}
				for _, part := range strings.Split(str, ",") {
					if p := strings.TrimSpace(part); p != "" {
						items = append(items, p)
					}
				}
				out[k] = items
			}
		}
	}
	return out
}

// schemaType is the first non-null type of a JSON Schema "type" (a string or a list).
func schemaType(t any) string {
	switch v := t.(type) {
	case string:
		return v
	case []any:
		for _, x := range v {
			if s, ok := x.(string); ok && s != "null" {
				return s
			}
		}
	}
	return ""
}

// addressAliases are other spellings of the address parts. The job address uses line1, line2, city, state, postcode
// and country; a file or API client that says postalCode, zip or region means the same thing.
var addressAliases = map[string]string{"postalCode": "postcode", "postal_code": "postcode", "zip": "postcode", "zipcode": "postcode",
	"region": "state", "province": "state"}

// canonicalAddress renames aliased address parts to the canonical ones. If both spellings are given, the canonical one wins.
func canonicalAddress(a map[string]any) map[string]any {
	out := make(map[string]any, len(a))
	for k, v := range a {
		if _, alias := addressAliases[k]; !alias {
			out[k] = v
		}
	}
	for k, v := range a {
		if to, alias := addressAliases[k]; alias {
			if _, have := out[to]; !have {
				out[to] = v
			}
		}
	}
	return out
}

// unknownJobTypeMessage names the job type that was not found and lists every valid key with its name.
func unknownJobTypeMessage(key string, types []*JobTypeRow) string {
	list := make([]string, 0, len(types))
	for _, t := range types {
		if t.Active {
			list = append(list, fmt.Sprintf("%s (%s)", t.Key, t.Name))
		}
	}
	if len(list) == 0 {
		return fmt.Sprintf("unknown job type '%s'; no job types are set up yet", key)
	}
	return fmt.Sprintf("unknown job type '%s'; use one of: %s", key, strings.Join(list, ", "))
}

// importLocationError checks a row's location. For a point it names the coordinate that is wrong and its value.
func importLocationError(g any) error {
	if m, ok := g.(map[string]any); ok && m["type"] == "Point" {
		if c, ok := m["coordinates"].([]any); ok && len(c) >= 2 {
			lon, lonOK := c[0].(float64)
			lat, latOK := c[1].(float64)
			switch {
			case !latOK:
				return httpx.Unprocessable("invalid_row", fmt.Sprintf("latitude %v is not a number", c[1]))
			case !lonOK:
				return httpx.Unprocessable("invalid_row", fmt.Sprintf("longitude %v is not a number", c[0]))
			case math.IsNaN(lat) || lat < -90 || lat > 90:
				return httpx.Unprocessable("invalid_row", fmt.Sprintf("latitude %v must be between -90 and 90", lat))
			case math.IsNaN(lon) || lon < -180 || lon > 180:
				return httpx.Unprocessable("invalid_row", fmt.Sprintf("longitude %v must be between -180 and 180", lon))
			}
		}
	}
	return AssertGeometry(g)
}
