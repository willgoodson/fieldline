package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
	"golang.org/x/text/language"
	"golang.org/x/text/message"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// JobTypeRow is a job type.
type JobTypeRow struct {
	Key               string
	Name              string
	Description       *string
	WorkflowKey       string
	CustomFieldSchema json.RawMessage
	DefaultPriority   string
	Active            bool
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// JobTypeView is the API shape of a job type.
type JobTypeView struct {
	Key               string          `json:"key"`
	Name              string          `json:"name"`
	Description       *string         `json:"description"`
	WorkflowKey       string          `json:"workflowKey"`
	CustomFieldSchema json.RawMessage `json:"customFieldSchema"`
	DefaultPriority   string          `json:"defaultPriority"`
	Active            bool            `json:"active"`
	CreatedAt         string          `json:"createdAt"`
	UpdatedAt         string          `json:"updatedAt"`
}

// ViewOfJobType renders a job type.
func ViewOfJobType(t *JobTypeRow) JobTypeView {
	return JobTypeView{Key: t.Key, Name: t.Name, Description: t.Description, WorkflowKey: t.WorkflowKey, CustomFieldSchema: t.CustomFieldSchema,
		DefaultPriority: t.DefaultPriority, Active: t.Active, CreatedAt: httpx.ISOTime(t.CreatedAt), UpdatedAt: httpx.ISOTime(t.UpdatedAt)}
}

const jobTypeColumns = "key, name, description, workflow_key, custom_field_schema, default_priority, active, created_at, updated_at"

func scanJobType(s scanner) (*JobTypeRow, error) {
	var t JobTypeRow
	if err := s.Scan(&t.Key, &t.Name, &t.Description, &t.WorkflowKey, &t.CustomFieldSchema, &t.DefaultPriority, &t.Active, &t.CreatedAt, &t.UpdatedAt); err != nil {
		return nil, err
	}
	return &t, nil
}

// compileSchema compiles a custom field schema as JSON Schema draft-07 with format assertions (Ajv with
// ajv-formats, not strict).
func compileSchema(raw []byte) (*jsonschema.Schema, error) {
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft7)
	c.AssertFormat()
	if err := c.AddResource("schema.json", doc); err != nil {
		return nil, err
	}
	return c.Compile("schema.json")
}

func compileCustomSchema(raw []byte) (*jsonschema.Schema, error) {
	var probe map[string]any
	if json.Unmarshal(raw, &probe) != nil || probe["type"] != "object" {
		return nil, httpx.Unprocessable("invalid_custom_field_schema", "customFieldSchema must have type 'object'")
	}
	sch, err := compileSchema(raw)
	if err != nil {
		return nil, httpx.Unprocessable("invalid_custom_field_schema", "customFieldSchema is not valid JSON Schema: "+err.Error())
	}
	return sch, nil
}

var (
	validatorsMu sync.Mutex
	validators   = map[string]*jsonschema.Schema{}
)

// ValidateCustomData validates a job's custom data against its job type's schema (422 invalid_custom_data). Compiled
// schemas are cached per schema revision (key@updatedAt), as in the TypeScript service.
func ValidateCustomData(t *JobTypeRow, data map[string]any) error {
	cacheKey := fmt.Sprintf("%s@%d", t.Key, t.UpdatedAt.UnixMilli())
	validatorsMu.Lock()
	sch := validators[cacheKey]
	validatorsMu.Unlock()
	if sch == nil {
		var err error
		sch, err = compileCustomSchema(t.CustomFieldSchema)
		if err != nil {
			return err
		}
		validatorsMu.Lock()
		validators[cacheKey] = sch
		validatorsMu.Unlock()
	}
	problems, err := SchemaProblems(t.CustomFieldSchema, sch, data)
	if err != nil {
		return err
	}
	if problems != nil {
		return httpx.Unprocessable("invalid_custom_data", "customData does not match the job type schema", map[string]any{"problems": problems})
	}
	return nil
}

// CompileSchema compiles a JSON Schema as Ajv with ajv-formats would (draft-07, format assertions).
func CompileSchema(raw []byte) (*jsonschema.Schema, error) { return compileSchema(raw) }

// SchemaProblems validates data against a compiled schema and lists what is wrong the way Ajv's allErrors does
// ({path, message} per failed keyword, in Ajv's order); nil when the data is valid. raw is the schema's JSON, used to
// order the problems.
func SchemaProblems(raw []byte, sch *jsonschema.Schema, data any) ([]workflow.Problem, error) {
	// Validate against the JSON form (numbers, nesting) the schema library expects.
	b, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	err = sch.Validate(inst)
	if err == nil {
		return nil, nil
	}
	ve, ok := err.(*jsonschema.ValidationError)
	if !ok {
		return nil, err
	}
	problems := []workflow.Problem{}
	ajvProblems(ve, &problems)
	sortAjvOrder(raw, problems)
	return problems, nil
}

func jsNum(r *big.Rat) string {
	f, _ := r.Float64()
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// ajvProblems flattens a validation error tree into Ajv's allErrors list: one problem per failed keyword (one per
// missing or extra property), worded as Ajv words them.
func ajvProblems(e *jsonschema.ValidationError, out *[]workflow.Problem) {
	path := ""
	for _, tok := range e.InstanceLocation {
		path += "/" + strings.NewReplacer("~", "~0", "/", "~1").Replace(tok)
	}
	if path == "" {
		path = "/"
	}
	add := func(msg string) { *out = append(*out, workflow.Problem{Path: path, Message: msg}) }
	recurse := func() {
		for _, c := range e.Causes {
			ajvProblems(c, out)
		}
	}
	switch k := e.ErrorKind.(type) {
	case *kind.Reference, *kind.Group, *kind.Schema, *kind.AllOf:
		recurse()
	case *kind.AnyOf:
		recurse()
		add("must match a schema in anyOf")
	case *kind.OneOf:
		recurse()
		add("must match exactly one schema in oneOf")
	case *kind.Not:
		add("must NOT be valid")
	case *kind.Type:
		add("must be " + strings.Join(k.Want, ","))
	case *kind.Required:
		for _, m := range k.Missing {
			add("must have required property '" + m + "'")
		}
	case *kind.AdditionalProperties:
		for range k.Properties {
			add("must NOT have additional properties")
		}
	case *kind.Enum:
		add("must be equal to one of the allowed values")
	case *kind.Const:
		add("must be equal to constant")
	case *kind.Minimum:
		add("must be >= " + jsNum(k.Want))
	case *kind.Maximum:
		add("must be <= " + jsNum(k.Want))
	case *kind.ExclusiveMinimum:
		add("must be > " + jsNum(k.Want))
	case *kind.ExclusiveMaximum:
		add("must be < " + jsNum(k.Want))
	case *kind.MultipleOf:
		add("must be multiple of " + jsNum(k.Want))
	case *kind.MinLength:
		add(fmt.Sprintf("must NOT have fewer than %d characters", k.Want))
	case *kind.MaxLength:
		add(fmt.Sprintf("must NOT have more than %d characters", k.Want))
	case *kind.MinItems:
		add(fmt.Sprintf("must NOT have fewer than %d items", k.Want))
	case *kind.MaxItems:
		add(fmt.Sprintf("must NOT have more than %d items", k.Want))
	case *kind.MinProperties:
		add(fmt.Sprintf("must NOT have fewer than %d properties", k.Want))
	case *kind.MaxProperties:
		add(fmt.Sprintf("must NOT have more than %d properties", k.Want))
	case *kind.Pattern:
		add(`must match pattern "` + k.Want + `"`)
	case *kind.Format:
		add(`must match format "` + k.Want + `"`)
	case *kind.UniqueItems:
		lo, hi := k.Duplicates[0], k.Duplicates[1]
		if lo > hi {
			lo, hi = hi, lo
		}
		add(fmt.Sprintf("must NOT have duplicate items (items ## %d and %d are identical)", hi, lo))
	case *kind.Contains:
		add("must contain at least 1 valid item(s)")
	case *kind.FalseSchema:
		add("boolean schema is false")
	default:
		if len(e.Causes) > 0 {
			recurse()
		} else {
			add(k.LocalizedString(message.NewPrinter(language.English)))
		}
	}
}

// GetJobType loads a job type; 404 when missing.
func GetJobType(ctx context.Context, q db.Querier, key string) (*JobTypeRow, error) {
	t, err := scanJobType(q.QueryRow(ctx, "SELECT "+jobTypeColumns+" FROM job_types WHERE key = $1", key))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Job type '" + key + "'")
		}
		return nil, err
	}
	return t, nil
}

// ListJobTypes lists every job type by key.
func ListJobTypes(ctx context.Context, q db.Querier) ([]*JobTypeRow, error) {
	rows, err := q.Query(ctx, "SELECT "+jobTypeColumns+" FROM job_types ORDER BY key")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*JobTypeRow{}
	for rows.Next() {
		t, err := scanJobType(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// JobTypeInput is the body of POST /job-types.
type JobTypeInput struct {
	Key               string          `json:"key"`
	Name              string          `json:"name"`
	Description       *string         `json:"description"`
	WorkflowKey       string          `json:"workflowKey"`
	CustomFieldSchema json.RawMessage `json:"customFieldSchema"`
	DefaultPriority   *string         `json:"defaultPriority"`
}

func isUnique(err error) bool {
	pe, ok := err.(*pgconn.PgError)
	if !ok {
		return false
	}
	return pe.Code == "23505"
}

// CreateJobType creates a job type.
func CreateJobType(ctx context.Context, q db.Querier, in JobTypeInput) (*JobTypeRow, error) {
	schema := in.CustomFieldSchema
	if len(schema) == 0 {
		schema = json.RawMessage(`{"type":"object"}`)
	}
	if _, err := compileCustomSchema(schema); err != nil {
		return nil, err
	}
	wf, err := workflow.LatestPublished(ctx, q, in.WorkflowKey)
	if err != nil {
		return nil, err
	}
	if wf == nil {
		return nil, httpx.BadRequest("workflow_not_published", fmt.Sprintf("workflow '%s' has no published version", in.WorkflowKey))
	}
	prio := "normal"
	if in.DefaultPriority != nil {
		prio = *in.DefaultPriority
	}
	t, err := scanJobType(q.QueryRow(ctx, `INSERT INTO job_types (key, name, description, workflow_key, custom_field_schema, default_priority)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING `+jobTypeColumns, in.Key, in.Name, in.Description, in.WorkflowKey, string(schema), prio))
	if err != nil {
		if isUnique(err) {
			return nil, httpx.Conflict("already_exists", fmt.Sprintf("job type '%s' already exists", in.Key))
		}
		return nil, err
	}
	return t, nil
}

// JobTypePatch is the body of PATCH /job-types/{key}; absent (or null) fields stay as they are.
type JobTypePatch struct {
	Name              *string         `json:"name"`
	Description       *string         `json:"description"`
	WorkflowKey       *string         `json:"workflowKey"`
	CustomFieldSchema json.RawMessage `json:"customFieldSchema"`
	DefaultPriority   *string         `json:"defaultPriority"`
	Active            *bool           `json:"active"`
}

// UpdateJobType changes a job type.
func UpdateJobType(ctx context.Context, q db.Querier, key string, p JobTypePatch) (*JobTypeRow, error) {
	var schema any
	if len(p.CustomFieldSchema) > 0 && string(p.CustomFieldSchema) != "null" {
		if _, err := compileCustomSchema(p.CustomFieldSchema); err != nil {
			return nil, err
		}
		schema = string(p.CustomFieldSchema)
	}
	if p.WorkflowKey != nil {
		wf, err := workflow.LatestPublished(ctx, q, *p.WorkflowKey)
		if err != nil {
			return nil, err
		}
		if wf == nil {
			return nil, httpx.BadRequest("workflow_not_published", fmt.Sprintf("workflow '%s' has no published version", *p.WorkflowKey))
		}
	}
	t, err := scanJobType(q.QueryRow(ctx, `UPDATE job_types SET
       name = COALESCE($2, name), description = COALESCE($3, description), workflow_key = COALESCE($4, workflow_key),
       custom_field_schema = COALESCE($5, custom_field_schema), default_priority = COALESCE($6, default_priority),
       active = COALESCE($7, active), updated_at = now()
     WHERE key = $1 RETURNING `+jobTypeColumns, key, p.Name, p.Description, p.WorkflowKey, schema, p.DefaultPriority, p.Active))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Job type '" + key + "'")
		}
		return nil, err
	}
	return t, nil
}

// DeleteJobType deletes a job type nobody has used. Once a job exists with this type, switch it off instead
// (PATCH active=false), so the job's history still makes sense. A type that a published workflow names (child
// jobs, child-job guards) can't go either.
func DeleteJobType(ctx context.Context, q db.Querier, key string) error {
	if _, err := GetJobType(ctx, q, key); err != nil {
		return err
	}
	var jobs int
	var wfs []string
	err := q.QueryRow(ctx, `SELECT (SELECT count(*)::int FROM jobs WHERE job_type = $1) AS jobs,
            COALESCE((SELECT array_agg(DISTINCT key ORDER BY key) FROM workflows
                      WHERE status <> 'retired'
                        AND (jsonb_path_exists(definition, '$.**.jobType ? (@ == $k)', jsonb_build_object('k', $1::text))
                          OR jsonb_path_exists(definition, '$.**.jobTypes[*] ? (@ == $k)', jsonb_build_object('k', $1::text)))), '{}') AS workflows`, key).Scan(&jobs, &wfs)
	if err != nil {
		return err
	}
	if jobs > 0 {
		return httpx.Conflict("job_type_in_use", fmt.Sprintf("%d job(s) use '%s'. Switch it off instead, so their history stays intact.", jobs, key), map[string]any{"jobs": jobs})
	}
	if len(wfs) > 0 {
		return httpx.Conflict("job_type_in_use", fmt.Sprintf("workflow(s) %s create or check '%s' jobs. Change those first.", joinComma(wfs), key), map[string]any{"workflows": wfs})
	}
	_, err = q.Exec(ctx, "DELETE FROM job_types WHERE key = $1", key)
	return err
}

func joinComma(s []string) string {
	out := ""
	for i, x := range s {
		if i > 0 {
			out += ", "
		}
		out += x
	}
	return out
}

// snode is the part of a schema that decides Ajv's error order: its properties in schema order, and its items.
type snode struct {
	order []string
	props map[string]*snode
	items *snode
}

func parseSNode(dec *json.Decoder) *snode {
	tok, err := dec.Token()
	if err != nil {
		return nil
	}
	n := &snode{props: map[string]*snode{}}
	switch tok {
	case json.Delim('['):
		for dec.More() {
			var skip json.RawMessage
			if dec.Decode(&skip) != nil {
				return n
			}
		}
		dec.Token()
		return n
	case json.Delim('{'):
	default:
		return n
	}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return n
		}
		key, _ := kt.(string)
		switch key {
		case "properties":
			if t, err := dec.Token(); err != nil || t != json.Delim('{') {
				continue
			}
			for dec.More() {
				pt, _ := dec.Token()
				pk, _ := pt.(string)
				n.order = append(n.order, pk)
				n.props[pk] = parseSNode(dec)
			}
			dec.Token()
		case "items":
			n.items = parseSNode(dec)
		default:
			var skip json.RawMessage
			if dec.Decode(&skip) != nil {
				return n
			}
		}
	}
	dec.Token()
	return n
}

// sortAjvOrder puts problems in the order Ajv reports them: a value's own keyword errors first, then its properties
// in schema order (items by index), depth first. Unknown paths keep their relative order.
func sortAjvOrder(schema []byte, ps []workflow.Problem) {
	root := parseSNode(json.NewDecoder(bytes.NewReader(schema)))
	keys := make([][]int, len(ps))
	for i, p := range ps {
		var key []int
		n := root
		if p.Path != "/" {
			for _, tok := range strings.Split(p.Path[1:], "/") {
				tok = strings.NewReplacer("~1", "/", "~0", "~").Replace(tok)
				rank := 1 << 20
				var next *snode
				if n != nil {
					if pn, ok := n.props[tok]; ok {
						next = pn
						for j, o := range n.order {
							if o == tok {
								rank = j
							}
						}
					} else if idx, err := strconv.Atoi(tok); err == nil && n.items != nil {
						rank, next = idx, n.items
					}
				}
				key = append(key, rank)
				n = next
			}
		}
		keys[i] = key
	}
	idx := make([]int, len(ps))
	for i := range idx {
		idx[i] = i
	}
	sort.SliceStable(idx, func(a, b int) bool {
		ka, kb := keys[idx[a]], keys[idx[b]]
		for i := 0; i < len(ka) && i < len(kb); i++ {
			if ka[i] != kb[i] {
				return ka[i] < kb[i]
			}
		}
		return len(ka) < len(kb)
	})
	sorted := make([]workflow.Problem, len(ps))
	for i, j := range idx {
		sorted[i] = ps[j]
	}
	copy(ps, sorted)
}
