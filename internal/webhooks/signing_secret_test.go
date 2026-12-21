package webhooks

import (
	"context"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/migrations"
)

func TestSigningSecretSealRoundTrip(t *testing.T) {
	ConfigureAuth("a-token-secret-a-token-secret-123456")
	plain := NewSecret()
	sealed, err := SealSigningSecret(plain)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(sealed, "enc:v1:") || strings.Contains(sealed, plain) {
		t.Fatalf("not sealed: %s", sealed)
	}
	if got, err := OpenSigningSecret(sealed); err != nil || got != plain {
		t.Fatalf("got %q %v", got, err)
	}
	// A plain value from an older version still opens.
	if got, err := OpenSigningSecret(plain); err != nil || got != plain {
		t.Fatalf("plain: %q %v", got, err)
	}
	// A changed token secret gives a readable error that never holds the secret.
	ConfigureAuth("another-token-secret-another-secret!")
	_, err = OpenSigningSecret(sealed)
	if err == nil || !strings.Contains(err.Error(), "token secret changed") || strings.Contains(err.Error(), plain) {
		t.Fatalf("wrong key: %v", err)
	}
}

func TestSealPlainSigningSecrets(t *testing.T) {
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
	ConfigureAuth("a-token-secret-a-token-secret-123456")
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck
	if _, err := tx.Exec(ctx, `INSERT INTO api_clients (id, name, secret_hash, role) VALUES ('cli_sealtest', 'x', 'x', 'admin')`); err != nil {
		t.Fatal(err)
	}
	plain := prefix + "cGxhaW5zZWNyZXQ"
	if _, err := tx.Exec(ctx, `INSERT INTO webhook_subscriptions (id, name, url, secret, event_types, owner_client) VALUES ('whk_sealtest', 'n', 'http://x', $1, '{}', 'cli_sealtest')`, plain); err != nil {
		t.Fatal(err)
	}
	for range 2 { // the second run finds nothing to do
		SealPlainSigningSecrets(ctx, tx, nil)
		var stored string
		if err := tx.QueryRow(ctx, `SELECT secret FROM webhook_subscriptions WHERE id = 'whk_sealtest'`).Scan(&stored); err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(stored, "enc:v1:") {
			t.Fatalf("not sealed: %s", stored)
		}
		if got, err := OpenSigningSecret(stored); err != nil || got != plain {
			t.Fatalf("got %q %v", got, err)
		}
	}
}
