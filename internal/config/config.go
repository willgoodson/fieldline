// Package config loads settings from the same environment variables as src/config.ts.
package config

import (
	"fmt"
	"os"
	"strconv"
)

// Port range services may bind in (local policy).
const (
	PortMin = 57000
	PortMax = 57500
)

// Config mirrors src/config.ts.
type Config struct {
	Host            string
	Port            int
	DatabaseURL     string
	TokenSecret     string
	TokenTTLSeconds int
	// RefreshTTLDays is the sliding lifetime of a person's refresh token (a signed-in device).
	RefreshTTLDays float64
	RunWorkers     bool
	LogLevel       string
	// TestHooks enables the /_test/* endpoints (JMS_TEST_HOOKS=1). Never set it in production.
	TestHooks bool
	// WebDir is the folder whose subfolders are served as pages (JMS_WEB_DIR, default: ./web).
	WebDir string
	// LeafletDir is served at /vendor/leaflet/ (JMS_LEAFLET_DIR, default: ./node_modules/leaflet/dist).
	LeafletDir string
	// Storage is nil when S3_ENDPOINT or S3_BUCKET is unset (attachment endpoints then answer 503).
	Storage *Storage
}

// Storage mirrors storageConfigFromEnv in src/attachments/storage.ts.
type Storage struct {
	Endpoint        string
	PublicEndpoint  string
	Region          string
	Bucket          string
	AccessKeyID     string
	SecretAccessKey string
	ForcePathStyle  bool
	PresignSeconds  int
}

// Getenv looks up a variable; os.LookupEnv in production, a map in tests.
type Getenv func(string) (string, bool)

// FromEnv loads the config from the process environment.
func FromEnv() (*Config, error) { return Load(os.LookupEnv) }

// LoadDB loads only what database-only commands (migrate, seed, client create) need.
func LoadDB(env Getenv) (string, error) {
	return required(env, "DATABASE_URL")
}

func get(env Getenv, name, def string) string {
	if v, ok := env(name); ok {
		return v
	}
	return def
}

func required(env Getenv, name string) (string, error) {
	v, _ := env(name)
	if v == "" {
		return "", fmt.Errorf("Missing required environment variable %s", name)
	}
	return v, nil
}

func number(env Getenv, name, def string) (float64, error) {
	s := get(env, name, def)
	n, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, fmt.Errorf("%s must be a number, got %q", name, s)
	}
	return n, nil
}

// Load validates like loadConfig: required variables, the port range, and a 32+ character token secret.
func Load(env Getenv) (*Config, error) {
	c := &Config{
		Host:       get(env, "JMS_HOST", "127.0.0.1"),
		RunWorkers: get(env, "JMS_RUN_WORKERS", "true") != "false",
		LogLevel:   get(env, "LOG_LEVEL", "info"),
		TestHooks:  get(env, "JMS_TEST_HOOKS", "") == "1",
		WebDir:     get(env, "JMS_WEB_DIR", "web"),
		LeafletDir: get(env, "JMS_LEAFLET_DIR", "node_modules/leaflet/dist"),
	}
	var err error
	if c.DatabaseURL, err = required(env, "DATABASE_URL"); err != nil {
		return nil, err
	}
	if c.TokenSecret, err = required(env, "JMS_TOKEN_SECRET"); err != nil {
		return nil, err
	}
	port, err := number(env, "JMS_PORT", strconv.Itoa(PortMin))
	if err != nil {
		return nil, err
	}
	c.Port = int(port)
	ttl, err := number(env, "JMS_TOKEN_TTL_SECONDS", "3600")
	if err != nil {
		return nil, err
	}
	c.TokenTTLSeconds = int(ttl)
	if c.RefreshTTLDays, err = number(env, "JMS_REFRESH_TTL_DAYS", "30"); err != nil {
		return nil, err
	}
	if c.Port < PortMin || c.Port > PortMax {
		return nil, fmt.Errorf("JMS_PORT must be within %d-%d, got %d", PortMin, PortMax, c.Port)
	}
	if !(c.RefreshTTLDays > 0) {
		return nil, fmt.Errorf("JMS_REFRESH_TTL_DAYS must be a positive number of days")
	}
	if len(c.TokenSecret) < 32 {
		return nil, fmt.Errorf("JMS_TOKEN_SECRET must be at least 32 characters")
	}
	c.Storage, err = storageFromEnv(env)
	return c, err
}

func storageFromEnv(env Getenv) (*Storage, error) {
	endpoint, _ := env("S3_ENDPOINT")
	bucket, _ := env("S3_BUCKET")
	if endpoint == "" || bucket == "" {
		return nil, nil
	}
	presign, err := number(env, "S3_PRESIGN_SECONDS", "900")
	if err != nil {
		return nil, err
	}
	return &Storage{
		Endpoint:        endpoint,
		PublicEndpoint:  get(env, "S3_PUBLIC_ENDPOINT", ""),
		Region:          get(env, "S3_REGION", "us-east-1"),
		Bucket:          bucket,
		AccessKeyID:     get(env, "S3_ACCESS_KEY_ID", ""),
		SecretAccessKey: get(env, "S3_SECRET_ACCESS_KEY", ""),
		ForcePathStyle:  get(env, "S3_FORCE_PATH_STYLE", "true") == "true",
		PresignSeconds:  int(presign),
	}, nil
}
