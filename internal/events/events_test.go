package events

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/migrations"
)

// testPool connects to TEST_DATABASE_URL (a fieldline_test database only); the test is skipped without one.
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
	return pool
}

func TestTypeMatches(t *testing.T) {
	p := []string{"job.*", "webhook.test"}
	for typ, want := range map[string]bool{"job.created": true, "job.": true, "jobs.created": false, "webhook.test": true, "webhook.tested": false} {
		if TypeMatches(p, typ) != want {
			t.Errorf("%s: want %v", typ, want)
		}
	}
}

// The change feed never skips events written concurrently: sequence order is commit order.
func TestFeedUnderConcurrentWriters(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()
	var start int64
	if err := pool.QueryRow(ctx, "SELECT COALESCE(max(seq), 0) FROM events").Scan(&start); err != nil {
		t.Fatal(err)
	}
	run := fmt.Sprintf("gotest_%p", t)
	var wg sync.WaitGroup
	for i := range 25 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := db.WithTx(ctx, pool, func(tx pgx.Tx) error {
				_, err := Emit(ctx, tx, New{Type: run + ".burst", Subject: fmt.Sprintf("s%d", i), Actor: Actor{ClientID: "system", Name: "test", Role: "admin"},
					Data: map[string]any{"i": i}})
				return err
			})
			if err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	seen := map[string]bool{}
	cursor := start
	for {
		rows, err := List(ctx, pool, Query{After: cursor, Limit: 7, Types: []string{run + ".*"}})
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) == 0 {
			break
		}
		for _, r := range rows {
			if r.Seq <= cursor {
				t.Fatalf("out of order: %d after %d", r.Seq, cursor)
			}
			cursor = r.Seq
			seen[*r.Subject] = true
			ce := ToCloudEvent(r)
			b, _ := json.Marshal(ce)
			var back map[string]any
			_ = json.Unmarshal(b, &back)
			data := back["data"].(map[string]any)
			if back["specversion"] != "1.0" || back["source"] != "/fieldline" || data["requestId"] != nil || data["actor"].(map[string]any)["name"] != "test" || data["i"] == nil {
				t.Fatalf("cloud event: %s", b)
			}
		}
	}
	if len(seen) != 25 {
		t.Fatalf("saw %d of 25 events", len(seen))
	}
}
