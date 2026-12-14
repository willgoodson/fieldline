package db

import (
	"context"
	"fmt"
	"io/fs"
	"regexp"
	"sort"

	"github.com/jackc/pgx/v5"
)

var migrationName = regexp.MustCompile(`^\d+_.+\.sql$`)

// Migrate applies pending NNN_name.sql files in name order, each in its own transaction, recording them in
// schema_migrations. Same table, lock and semantics as src/db/migrate.ts, so either server can migrate a database.
func Migrate(ctx context.Context, pool *Pool, files fs.FS, log func(string)) ([]string, error) {
	if log == nil {
		log = func(string) {}
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	// Serialize concurrent migrators (several API instances, parallel test files).
	if _, err := conn.Exec(ctx, "SELECT pg_advisory_lock($1)", MigrationLock); err != nil {
		return nil, err
	}
	defer func() { _, _ = conn.Exec(context.WithoutCancel(ctx), "SELECT pg_advisory_unlock($1)", MigrationLock) }()
	if _, err := conn.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		return nil, err
	}
	rows, err := conn.Query(ctx, "SELECT name FROM schema_migrations")
	if err != nil {
		return nil, err
	}
	done := map[string]bool{}
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			return nil, err
		}
		done[n] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	entries, err := fs.ReadDir(files, ".")
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && migrationName.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	var applied []string
	for _, name := range names {
		if done[name] {
			continue
		}
		sql, err := fs.ReadFile(files, name)
		if err != nil {
			return applied, err
		}
		err = WithTx(ctx, conn, func(tx pgx.Tx) error {
			// Simple protocol: a migration file holds many statements.
			if _, err := tx.Conn().PgConn().Exec(ctx, string(sql)).ReadAll(); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, "INSERT INTO schema_migrations (name) VALUES ($1)", name)
			return err
		})
		if err != nil {
			return applied, fmt.Errorf("Migration %s failed: %w", name, err)
		}
		applied = append(applied, name)
		log("applied " + name)
	}
	return applied, nil
}
