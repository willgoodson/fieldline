// Package app holds the dependencies every module shares. Module packages take an *App in their Register
// function; internal/server wires them together.
package app

import (
	"log/slog"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/willgoodson/fieldline/internal/config"
	"github.com/willgoodson/fieldline/internal/storage"
)

// App is the shared state of a running server.
type App struct {
	Pool   *pgxpool.Pool
	Config *config.Config
	// Storage keeps attachment bytes: local disk, S3 or FTP, as set in /ops/.
	Storage *storage.Manager
	Log     *slog.Logger
}
