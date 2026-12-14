// Package jobs is the jobs module (src/jobs): the job repository with search, keyset sort and include; the
// service for create, update, merge patch, transitions with guards and actions, holds, tasks and external refs;
// job types; the /jobs, /tasks, /job-types and /workflows routes; and workflow migration. Other modules import it
// for FetchJob, View, ListTasks and friends.
package jobs

import (
	"encoding/json"
	"time"

	"github.com/willgoodson/fieldline/internal/httpx"
)

// ExternalRef is a link from a job to a record in another system.
type ExternalRef struct {
	System     string          `json:"system"`
	ExternalID string          `json:"externalId"`
	Snapshot   json.RawMessage `json:"snapshot"`
	SyncedAt   string          `json:"syncedAt"`
}

// SiteContact is who to call on site, and how to get in.
type SiteContact struct {
	Name  *string `json:"name"`
	Phone *string `json:"phone"`
	Notes *string `json:"notes"`
}

// Row is a job joined with its workflow version, the stage name, external refs and open hold types.
type Row struct {
	ID              string
	Number          string
	JobType         string
	WorkflowID      string
	WorkflowKey     string
	WorkflowVersion int
	Stage           string
	StageName       string
	StageCategory   string
	Department      *string
	StageEnteredAt  time.Time
	SLADueAt        *time.Time
	Title           string
	Description     *string
	Priority        string
	// Location is the GeoJSON geometry, nil when the job has none.
	Location      json.RawMessage
	Address       json.RawMessage
	ParentID      *string
	AssignedOrgID *string
	CustomData    json.RawMessage
	Version       int
	CreatedBy     string
	CreatedAt     time.Time
	UpdatedAt     time.Time
	ClosedAt      *time.Time
	SiteContact   json.RawMessage
	ExternalRefs  []ExternalRef
	OpenHoldTypes []string
}

// CustomDataMap decodes the job's custom data.
func (r *Row) CustomDataMap() map[string]any {
	m := map[string]any{}
	_ = json.Unmarshal(r.CustomData, &m)
	if m == nil {
		m = map[string]any{}
	}
	return m
}

// Contact decodes the job's site contact (nil when unset).
func (r *Row) Contact() *SiteContact {
	if len(r.SiteContact) == 0 || string(r.SiteContact) == "null" {
		return nil
	}
	var c SiteContact
	if json.Unmarshal(r.SiteContact, &c) != nil {
		return nil
	}
	return &c
}

// StageView is the stage block of a job.
type StageView struct {
	Key        string  `json:"key"`
	Name       string  `json:"name"`
	Category   string  `json:"category"`
	Department *string `json:"department"`
	EnteredAt  string  `json:"enteredAt"`
	SLADueAt   *string `json:"slaDueAt"`
}

// WorkflowRef names the workflow version a job runs on.
type WorkflowRef struct {
	Key     string `json:"key"`
	Version int    `json:"version"`
}

// JobView is the API shape of a job (the TypeBox Job schema, field order included).
type JobView struct {
	ID            string          `json:"id"`
	Number        string          `json:"number"`
	JobType       string          `json:"jobType"`
	Workflow      WorkflowRef     `json:"workflow"`
	Stage         StageView       `json:"stage"`
	Title         string          `json:"title"`
	Description   *string         `json:"description"`
	Priority      string          `json:"priority"`
	Location      json.RawMessage `json:"location"`
	Address       json.RawMessage `json:"address"`
	ParentID      *string         `json:"parentId"`
	AssignedOrgID *string         `json:"assignedOrgId"`
	CustomData    json.RawMessage `json:"customData"`
	ExternalRefs  []ExternalRef   `json:"externalRefs"`
	OnHold        bool            `json:"onHold"`
	OpenHoldTypes []string        `json:"openHoldTypes"`
	Version       int             `json:"version"`
	CreatedBy     string          `json:"createdBy"`
	CreatedAt     string          `json:"createdAt"`
	UpdatedAt     string          `json:"updatedAt"`
	ClosedAt      *string         `json:"closedAt"`
	SiteContact   *SiteContact    `json:"siteContact"`
}

// View renders a job row (jobView).
func View(r *Row) JobView {
	refs := r.ExternalRefs
	if refs == nil {
		refs = []ExternalRef{}
	}
	holds := r.OpenHoldTypes
	if holds == nil {
		holds = []string{}
	}
	return JobView{
		ID: r.ID, Number: r.Number, JobType: r.JobType,
		Workflow: WorkflowRef{Key: r.WorkflowKey, Version: r.WorkflowVersion},
		Stage: StageView{Key: r.Stage, Name: r.StageName, Category: r.StageCategory, Department: r.Department,
			EnteredAt: httpx.ISOTime(r.StageEnteredAt), SLADueAt: httpx.ISOTimePtr(r.SLADueAt)},
		Title: r.Title, Description: r.Description, Priority: r.Priority,
		Location: r.Location, Address: r.Address, ParentID: r.ParentID, AssignedOrgID: r.AssignedOrgID,
		CustomData: r.CustomData, ExternalRefs: refs, OnHold: len(holds) > 0, OpenHoldTypes: holds,
		Version: r.Version, CreatedBy: r.CreatedBy, CreatedAt: httpx.ISOTime(r.CreatedAt), UpdatedAt: httpx.ISOTime(r.UpdatedAt),
		ClosedAt: httpx.ISOTimePtr(r.ClosedAt), SiteContact: r.Contact(),
	}
}

// TaskRow is a task.
type TaskRow struct {
	ID          string
	JobID       string
	Department  string
	Title       string
	Description *string
	Status      string // open, in_progress, done, cancelled
	Assignee    *string
	DueAt       *time.Time
	Stage       *string
	CreatedBy   string
	Version     int
	CreatedAt   time.Time
	UpdatedAt   time.Time
	CompletedAt *time.Time
}

// TaskView is the API shape of a task.
type TaskView struct {
	ID          string  `json:"id"`
	JobID       string  `json:"jobId"`
	Department  string  `json:"department"`
	Title       string  `json:"title"`
	Description *string `json:"description"`
	Status      string  `json:"status"`
	Assignee    *string `json:"assignee"`
	DueAt       *string `json:"dueAt"`
	Stage       *string `json:"stage"`
	CreatedBy   string  `json:"createdBy"`
	Version     int     `json:"version"`
	CreatedAt   string  `json:"createdAt"`
	UpdatedAt   string  `json:"updatedAt"`
	CompletedAt *string `json:"completedAt"`
}

// ViewOfTask renders a task (taskView).
func ViewOfTask(t *TaskRow) TaskView {
	return TaskView{ID: t.ID, JobID: t.JobID, Department: t.Department, Title: t.Title, Description: t.Description, Status: t.Status,
		Assignee: t.Assignee, DueAt: httpx.ISOTimePtr(t.DueAt), Stage: t.Stage, CreatedBy: t.CreatedBy, Version: t.Version,
		CreatedAt: httpx.ISOTime(t.CreatedAt), UpdatedAt: httpx.ISOTime(t.UpdatedAt), CompletedAt: httpx.ISOTimePtr(t.CompletedAt)}
}

// HoldRow is a hold.
type HoldRow struct {
	ID              string
	JobID           string
	Type            string
	Reason          *string
	OwnerDepartment *string
	ExpectedClearAt *time.Time
	CreatedBy       string
	CreatedAt       time.Time
	ClearedAt       *time.Time
	ClearedBy       *string
	ClearNote       *string
}

// HoldView is the API shape of a hold.
type HoldView struct {
	ID              string  `json:"id"`
	JobID           string  `json:"jobId"`
	Type            string  `json:"type"`
	Reason          *string `json:"reason"`
	OwnerDepartment *string `json:"ownerDepartment"`
	ExpectedClearAt *string `json:"expectedClearAt"`
	CreatedBy       string  `json:"createdBy"`
	CreatedAt       string  `json:"createdAt"`
	ClearedAt       *string `json:"clearedAt"`
	ClearedBy       *string `json:"clearedBy"`
	ClearNote       *string `json:"clearNote"`
	Open            bool    `json:"open"`
}

// ViewOfHold renders a hold (holdView).
func ViewOfHold(h *HoldRow) HoldView {
	return HoldView{ID: h.ID, JobID: h.JobID, Type: h.Type, Reason: h.Reason, OwnerDepartment: h.OwnerDepartment,
		ExpectedClearAt: httpx.ISOTimePtr(h.ExpectedClearAt), CreatedBy: h.CreatedBy, CreatedAt: httpx.ISOTime(h.CreatedAt),
		ClearedAt: httpx.ISOTimePtr(h.ClearedAt), ClearedBy: h.ClearedBy, ClearNote: h.ClearNote, Open: h.ClearedAt == nil}
}
