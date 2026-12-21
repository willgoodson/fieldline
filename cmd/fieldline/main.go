// Command fieldline is the Fieldline server and its admin tasks.
//
//	fieldline serve                                   run the API and web pages (migrates first)
//	fieldline migrate                                 apply pending migrations
//	fieldline seed [--upgrade-workflows]              migrate, then load the fiber starter configuration
//	fieldline client create --name N [--role R] [--scopes a,b] [--org ID] [--departments a,b]
//
// Configuration comes from the environment, with the same variables as the TypeScript server (src/config.ts).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/willgoodson/fieldline/internal/attachments"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/auth"
	"github.com/willgoodson/fieldline/internal/config"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/integrations"
	"github.com/willgoodson/fieldline/internal/netguard"
	"github.com/willgoodson/fieldline/internal/seed"
	"github.com/willgoodson/fieldline/internal/server"
	"github.com/willgoodson/fieldline/internal/storage"
	"github.com/willgoodson/fieldline/internal/webhooks"
	"github.com/willgoodson/fieldline/internal/workers"
	"github.com/willgoodson/fieldline/migrations"
)

const usage = `usage:
  fieldline serve
  fieldline migrate
  fieldline seed [--upgrade-workflows]
  fieldline client create --name NAME [--role ROLE] [--scopes a,b] [--org ORG_ID] [--departments a,b]`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	switch os.Args[1] {
	case "serve":
		err = serve(ctx)
	case "migrate":
		err = migrate(ctx)
	case "seed":
		err = seedCmd(ctx, os.Args[2:])
	case "client":
		if len(os.Args) < 3 || os.Args[2] != "create" {
			err = errors.New(usage)
		} else {
			err = createClient(ctx, os.Args[3:])
		}
	default:
		err = errors.New(usage)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func logger(level string) *slog.Logger {
	var l slog.Level
	switch strings.ToLower(level) {
	case "debug", "trace":
		l = slog.LevelDebug
	case "warn":
		l = slog.LevelWarn
	case "error", "fatal":
		l = slog.LevelError
	case "silent":
		l = slog.LevelError + 100
	default:
		l = slog.LevelInfo
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: l}))
}

func openDB(ctx context.Context) (*db.Pool, error) {
	url, err := config.LoadDB(os.LookupEnv)
	if err != nil {
		return nil, errors.New("DATABASE_URL is not set")
	}
	return db.Open(ctx, url)
}

func serve(ctx context.Context) error {
	cfg, err := config.FromEnv()
	if err != nil {
		return err
	}
	log := logger(cfg.LogLevel)
	for _, d := range cfg.Deprecations {
		log.Warn(d)
	}
	// Outbound connections to admin-supplied destinations (webhooks, URL checks, SMTP, S3, FTP) go through netguard.
	netguard.SetPolicy(cfg.Outbound)
	if cfg.Outbound.BlockPrivate {
		log.Info("outbound connections to loopback and private networks are blocked (FIELDLINE_OUTBOUND_PRIVATE=block)")
	}
	pool, err := db.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	if _, err := db.Migrate(ctx, pool, migrations.FS, func(m string) { log.Info(m) }); err != nil {
		return err
	}
	// File storage: local disk unless the environment (first start) or an admin (in /ops/) chose S3 or FTP.
	store, err := storage.NewManager(ctx, pool, cfg.TokenSecret, cfg.Storage, log)
	if err != nil {
		return fmt.Errorf("storage: %w", err)
	}
	kind, backend, err := store.Active(ctx)
	if err == nil {
		err = backend.Check(ctx)
	}
	if err != nil {
		log.Warn("file storage is not usable yet; fix it in /ops/ (File storage)", "backend", kind, "err", err)
	} else {
		log.Info("file storage ready", "backend", kind)
	}
	a := &app.App{Pool: pool, Config: cfg, Storage: store, Log: log}
	handler, err := server.Handler(a)
	if err != nil {
		return err
	}
	// Outbox relay, webhook delivery, SLA breach tick, idempotency purge and integration polling (FIELDLINE_RUN_WORKERS=false turns them off).
	// Uploads started but never finished are removed after a day, with any file already written.
	purgeUploads := func(ctx context.Context) error {
		n, err := attachments.PurgeStalePending(ctx, pool, store, 24)
		if n > 0 {
			log.Info("removed abandoned uploads", "count", n)
		}
		return err
	}
	workersCtx, stopWorkers := context.WithCancel(ctx)
	waitWorkers := func() {}
	if cfg.RunWorkers {
		waitDelivery := workers.Start(workersCtx, pool, log, webhooks.DefaultWorkerOptions(), purgeUploads)
		// Inbound integrations that check a URL instead of receiving messages.
		waitPolling := workers.StartPolling(workersCtx, pool, integrations.SealKey(cfg.TokenSecret), log)
		waitWorkers = func() { waitDelivery(); waitPolling() }
	}
	defer func() { stopWorkers(); waitWorkers() }()

	srv := &http.Server{Addr: net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)), Handler: handler, ReadHeaderTimeout: 30 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	log.Info("server listening", "address", "http://"+srv.Addr)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}

func migrate(ctx context.Context) error {
	pool, err := openDB(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	applied, err := db.Migrate(ctx, pool, migrations.FS, func(m string) { fmt.Println(m) })
	if err != nil {
		return err
	}
	if len(applied) > 0 {
		fmt.Printf("%d migration(s) applied\n", len(applied))
	} else {
		fmt.Println("database is up to date")
	}
	return nil
}

func seedCmd(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("seed", flag.ContinueOnError)
	upgrade := fs.Bool("upgrade-workflows", false, "publish seeded workflows and forms whose definition changed as new versions")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pool, err := openDB(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	if _, err := db.Migrate(ctx, pool, migrations.FS, func(m string) { fmt.Println(m) }); err != nil {
		return err
	}
	if err := seed.Fiber(ctx, pool, func(m string) { fmt.Println(m) }, *upgrade); err != nil {
		return err
	}
	fmt.Println("seed complete")
	return nil
}

func splitList(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(s, ",")
}

// createClient bootstraps API clients from the command line (scripts/create-client.ts), e.g. the first admin.
func createClient(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("client create", flag.ContinueOnError)
	name := fs.String("name", "", "client name (required)")
	role := fs.String("role", "admin", "role: "+strings.Join(auth.Roles, ", "))
	scopes := fs.String("scopes", "", "comma-separated scopes (default: all for admin, jobs:read otherwise)")
	org := fs.String("org", "", "org id (contractors)")
	departments := fs.String("departments", "", "comma-separated departments")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *name == "" {
		return errors.New("--name is required")
	}
	if !slices.Contains(auth.Roles, *role) {
		return fmt.Errorf("--role must be one of %s", strings.Join(auth.Roles, ", "))
	}
	sc := splitList(*scopes)
	if sc == nil {
		if *role == "admin" {
			sc = slices.Clone(auth.Scopes)
		} else {
			sc = []string{"jobs:read"}
		}
	}
	pool, err := openDB(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	var orgID *string
	if *org != "" {
		orgID = org
	}
	c, err := auth.CreateClient(ctx, pool, auth.NewClient{Name: *name, Role: *role, Scopes: sc, OrgID: orgID, Departments: splitList(*departments)})
	if err != nil {
		return err
	}
	out, _ := json.MarshalIndent(map[string]any{"client_id": c.Client.ID, "client_secret": c.Secret, "role": *role, "scopes": sc}, "", "  ")
	fmt.Println(string(out))
	fmt.Fprintln(os.Stderr, "Store the secret now: it cannot be shown again.")
	return nil
}
