package jobs_test

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/auth"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/seed"
	"github.com/willgoodson/fieldline/internal/sla"
	"github.com/willgoodson/fieldline/internal/workflow"
	"github.com/willgoodson/fieldline/migrations"
)

func TestAssertGeometry(t *testing.T) {
	if err := jobs.AssertGeometry(map[string]any{"type": "Point", "coordinates": []any{-97.74, 30.27}}); err != nil {
		t.Fatalf("valid point rejected: %v", err)
	}
	err := jobs.AssertGeometry(map[string]any{"type": "Circle", "coordinates": []any{0.0, 0.0}})
	he, ok := err.(*httpx.Error)
	if !ok || he.Code != "invalid_location" {
		t.Fatalf("expected invalid_location, got %v", err)
	}
	want := "location.type must be one of Point, LineString, Polygon, MultiPoint, MultiLineString, MultiPolygon"
	if he.Title != want {
		t.Fatalf("title = %q, want %q", he.Title, want)
	}
	err = jobs.AssertGeometry(map[string]any{"type": "Point", "coordinates": []any{200.0, 95.0}})
	if he, ok := err.(*httpx.Error); !ok || he.Code != "invalid_location" {
		t.Fatalf("expected out-of-range coordinates rejected, got %v", err)
	}
}

func testPool(t *testing.T) *db.Pool {
	t.Helper()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	if !regexp.MustCompile(`/fieldline_test(_\d+)?(\?|$)`).MatchString(url) {
		t.Fatalf("refusing to use non-test database %s", url)
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err := db.Migrate(ctx, pool, migrations.FS, nil); err != nil {
		t.Fatal(err)
	}
	if err := seed.Fiber(ctx, pool, nil, false); err != nil {
		t.Fatal(err)
	}
	return pool
}

func TestWorkflowActionsChildrenNotifyAndMigrate(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()
	suffix := strings.ToLower(ids.New("t")[2:10])
	wfChildKey := "gt_child_" + suffix
	wfParentKey := "gt_parent_" + suffix
	jtChildKey := "gt_child_jt_" + suffix
	jtParentKey := "gt_parent_jt_" + suffix

	createdClient, err := auth.CreateClient(ctx, pool, auth.NewClient{
		Name:        "go-test-admin-" + suffix,
		Role:        "admin",
		Scopes:      auth.Scopes,
		Departments: []string{"field_ops"},
	})
	if err != nil {
		t.Fatal(err)
	}
	adminP := &httpx.Principal{
		ClientID:    createdClient.Client.ID,
		Name:        createdClient.Client.Name,
		Role:        "admin",
		Scopes:      auth.Scopes,
		Departments: []string{"field_ops"},
	}
	svcCtx := jobs.Ctx{DB: pool, Principal: adminP, RequestID: "req-" + suffix}

	// 1. Publish child workflow + job type.
	childDefV1 := json.RawMessage(`{
		"initialStage": "planned",
		"stages": [
			{"key": "planned", "name": "Planned", "category": "open", "department": "field_ops", "slaHours": 24},
			{"key": "scheduled", "name": "Scheduled", "category": "active", "department": "field_ops", "slaHours": 12},
			{"key": "complete", "name": "Complete", "category": "done"}
		],
		"transitions": [
			{"key": "schedule", "name": "Schedule", "from": ["planned"], "to": "scheduled"},
			{"key": "finish", "name": "Finish", "from": ["scheduled"], "to": "complete", "guards": [{"type": "dependenciesComplete"}]}
		]
	}`)
	if err := db.WithTx(ctx, pool, func(tx pgx.Tx) error {
		if _, err := workflow.SaveDraft(ctx, tx, wfChildKey, "Child WF", childDefV1); err != nil {
			return err
		}
		_, err := workflow.PublishDraft(ctx, tx, wfChildKey, adminP.Actor(), svcCtx.RequestID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := jobs.CreateJobType(ctx, pool, jobs.JobTypeInput{
		Key: jtChildKey, Name: "Child JT", WorkflowKey: wfChildKey,
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Publish parent workflow with createChildJobs (dependsOn) and notify + send.
	parentDef := json.RawMessage(`{
		"initialStage": "open",
		"stages": [
			{"key": "open", "name": "Open", "category": "open", "department": "engineering"},
			{"key": "building", "name": "Building", "category": "active", "department": "construction"},
			{"key": "done", "name": "Done", "category": "done"}
		],
		"transitions": [
			{
				"key": "release",
				"name": "Release",
				"from": ["open"],
				"to": "building",
				"actions": [
					{
						"type": "createChildJobs",
						"jobs": [
							{"key": "first", "jobType": "` + jtChildKey + `", "title": "First"},
							{"key": "second", "jobType": "` + jtChildKey + `", "title": "Second", "dependsOn": ["first"]}
						]
					},
					{
						"type": "notify",
						"to": {"departments": ["field_ops"]},
						"message": "Released {number}: {title} at {address}",
						"urgent": true
					},
					{"type": "send", "target": "gis"}
				]
			},
			{
				"key": "close",
				"name": "Close",
				"from": ["building"],
				"to": "done",
				"guards": [{"type": "childrenComplete", "min": 2}]
			}
		]
	}`)
	if err := db.WithTx(ctx, pool, func(tx pgx.Tx) error {
		if _, err := workflow.SaveDraft(ctx, tx, wfParentKey, "Parent WF", parentDef); err != nil {
			return err
		}
		_, err := workflow.PublishDraft(ctx, tx, wfParentKey, adminP.Actor(), svcCtx.RequestID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := jobs.CreateJobType(ctx, pool, jobs.JobTypeInput{
		Key: jtParentKey, Name: "Parent JT", WorkflowKey: wfParentKey,
	}); err != nil {
		t.Fatal(err)
	}

	// 3. Create parent job and transition to building -> spawns 2 children, notifies field_ops, emits job.sent.
	parent, err := jobs.CreateJob(ctx, svcCtx, jobs.CreateInput{
		JobType:  jtParentKey,
		Title:    "Main Build",
		Address:  json.RawMessage(`{"city":"Austin","line1":"100 Congress Ave","state":"TX"}`),
		Location: json.RawMessage(`{"type":"Point","coordinates":[-97.74,30.27]}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := jobs.TransitionJob(ctx, svcCtx, parent.ID, jobs.TransitionInput{Transition: "release"}, nil); err != nil {
		t.Fatal(err)
	}

	var msg string
	if err := pool.QueryRow(ctx, "SELECT message FROM notifications WHERE recipient = $1 AND job_id = $2", adminP.ClientID, parent.ID).Scan(&msg); err != nil {
		t.Fatalf("expected notification row: %v", err)
	}
	wantMsg := "Released " + parent.Number + ": Main Build at 100 Congress Ave, Austin, TX"
	if msg != wantMsg {
		t.Fatalf("notification message = %q, want %q", msg, wantMsg)
	}

	// Verify children and dependencies_met event when first child finishes.
	listed, err := jobs.List(ctx, pool, jobs.Filters{ParentID: parent.ID}, adminP)
	if err != nil || len(listed.Items) != 2 {
		t.Fatalf("expected 2 children, got %d (err=%v)", len(listed.Items), err)
	}
	var firstID, secondID string
	for _, it := range listed.Items {
		jv := it.(jobs.JobView)
		if strings.HasPrefix(jv.Title, "First") {
			firstID = jv.ID
		} else {
			secondID = jv.ID
		}
	}
	if _, err := jobs.TransitionJob(ctx, svcCtx, secondID, jobs.TransitionInput{Transition: "schedule"}, nil); err != nil {
		t.Fatal(err)
	}
	// Second child is blocked on first child via dependenciesComplete.
	if _, err := jobs.TransitionJob(ctx, svcCtx, secondID, jobs.TransitionInput{Transition: "finish"}, nil); err == nil {
		t.Fatal("expected second child blocked by dependenciesComplete")
	}
	// Move first child to scheduled, then test workflow migration on both children before completing!
	if _, err := jobs.TransitionJob(ctx, svcCtx, firstID, jobs.TransitionInput{Transition: "schedule"}, nil); err != nil {
		t.Fatal(err)
	}

	// 4. Publish v2 of child workflow renaming "scheduled" -> "in_field", then test MigrateJobs.
	childDefV2 := json.RawMessage(`{
		"initialStage": "planned",
		"stages": [
			{"key": "planned", "name": "Planned", "category": "open", "department": "field_ops", "slaHours": 24},
			{"key": "in_field", "name": "In Field", "category": "active", "department": "field_ops", "slaHours": 12},
			{"key": "complete", "name": "Complete", "category": "done"}
		],
		"transitions": [
			{"key": "schedule", "name": "Schedule", "from": ["planned"], "to": "in_field"},
			{"key": "finish", "name": "Finish", "from": ["in_field"], "to": "complete", "guards": [{"type": "dependenciesComplete"}]}
		]
	}`)
	if err := db.WithTx(ctx, pool, func(tx pgx.Tx) error {
		if _, err := workflow.SaveDraft(ctx, tx, wfChildKey, "Child WF v2", childDefV2); err != nil {
			return err
		}
		_, err := workflow.PublishDraft(ctx, tx, wfChildKey, adminP.Actor(), svcCtx.RequestID)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	unmapped, err := jobs.MigrateJobs(ctx, pool, wfChildKey, jobs.MigrationRequest{
		FromVersion: 1, JobIDs: []string{firstID, secondID},
	}, adminP.Actor(), svcCtx.RequestID)
	if err != nil {
		t.Fatal(err)
	}
	if unmapped.Applied || unmapped.Summary.Failed != 2 {
		t.Fatalf("expected unmapped refusal, got %+v", unmapped)
	}
	if _, err := jobs.MigrateJobs(ctx, pool, wfChildKey, jobs.MigrationRequest{
		FromVersion: 1, StageMap: map[string]string{"scheduled": "complete"},
	}, adminP.Actor(), svcCtx.RequestID); err == nil {
		t.Fatal("expected invalid_stage_map for terminal target stage")
	}

	migrated, err := jobs.MigrateJobs(ctx, pool, wfChildKey, jobs.MigrationRequest{
		FromVersion: 1, JobIDs: []string{firstID, secondID}, StageMap: map[string]string{"scheduled": "in_field"},
	}, adminP.Actor(), svcCtx.RequestID)
	if err != nil {
		t.Fatal(err)
	}
	if !migrated.Applied || migrated.Summary.Movable != 2 {
		t.Fatalf("expected migration applied to 2 jobs, got %+v", migrated)
	}
	hist, err := sla.StageHistory(ctx, pool, firstID)
	if err != nil || len(hist) != 3 || hist[2].Stage != "in_field" {
		t.Fatalf("unexpected stage history after migration: %+v (err=%v)", hist, err)
	}

	// 5. Finish first child -> emits job.dependencies_met on second child -> finish second -> close parent.
	if _, err := jobs.TransitionJob(ctx, svcCtx, firstID, jobs.TransitionInput{Transition: "finish"}, nil); err != nil {
		t.Fatal(err)
	}
	evs, err := events.List(ctx, pool, events.Query{JobID: secondID, Types: []string{"job.dependencies_met"}, Limit: 10})
	if err != nil || len(evs) != 1 {
		t.Fatalf("expected job.dependencies_met on second child, got %d (err=%v)", len(evs), err)
	}
	if _, err := jobs.TransitionJob(ctx, svcCtx, secondID, jobs.TransitionInput{Transition: "finish"}, nil); err != nil {
		t.Fatal(err)
	}
	closedParent, err := jobs.TransitionJob(ctx, svcCtx, parent.ID, jobs.TransitionInput{Transition: "close"}, nil)
	if err != nil || closedParent.StageCategory != "done" {
		t.Fatalf("expected parent closed, got %+v (err=%v)", closedParent, err)
	}
}
