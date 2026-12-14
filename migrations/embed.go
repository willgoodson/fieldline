// Package migrations embeds the SQL schema migrations shared by the TypeScript and Go servers.
package migrations

import "embed"

// FS holds every NNN_name.sql file; they are applied in name order.
//
//go:embed *.sql
var FS embed.FS
