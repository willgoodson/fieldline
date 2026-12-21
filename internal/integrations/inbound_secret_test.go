package integrations

import (
	"context"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/secrets"
	"github.com/willgoodson/fieldline/migrations"
)

func TestInboundKeyIsPerPurpose(t *testing.T) {
	const tok = "a-token-secret-a-token-secret-123456"
	in, poll := InboundKey(tok), SealKey(tok)
	sealed, err := secrets.Seal(in, "whsec_x")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := secrets.Unseal(poll, sealed); err == nil {
		t.Fatal("poll key opened an inbound secret")
	}
	if _, err := secrets.Unseal(InboundKey("another-token-secret-another-secret!"), sealed); err == nil {
		t.Fatal("a different token secret opened it")
	}
}

func TestSealPlainInboundSecrets(t *testing.T) {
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
	defer pool.Close()
	if _, err := db.Migrate(ctx, pool, migrations.FS, nil); err != nil {
		t.Fatal(err)
	}
	key := InboundKey("a-token-secret-a-token-secret-123456")
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck
	if _, err := tx.Exec(ctx, `INSERT INTO api_clients (id, name, secret_hash, role) VALUES ('cli_sealtest2', 'x', 'x', 'service')`); err != nil {
		t.Fatal(err)
	}
	const plain = "whsec_cGxhaW5pbmJvdW5k"
	if _, err := tx.Exec(ctx, `INSERT INTO integrations (key, adapter, name, client_id, inbound_secret) VALUES ('sealtest', 'generic', 'n', 'cli_sealtest2', $1)`, plain); err != nil {
		t.Fatal(err)
	}
	for range 2 { // the second run finds nothing to do
		SealPlainInboundSecrets(ctx, tx, key, nil)
		var stored string
		if err := tx.QueryRow(ctx, `SELECT inbound_secret FROM integrations WHERE key = 'sealtest'`).Scan(&stored); err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(stored, "enc:v1:") {
			t.Fatalf("not sealed: %s", stored)
		}
		if got, err := secrets.Unseal(key, stored); err != nil || got != plain {
			t.Fatalf("got %q %v", got, err)
		}
	}
}
