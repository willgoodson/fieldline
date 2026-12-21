// Package config loads settings from the same environment variables as src/config.ts.
package config

import (
	"fmt"
	"net/netip"
	"os"
	"strconv"
	"strings"

	"github.com/willgoodson/fieldline/internal/netguard"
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
	// TestHooks enables the /_test/* endpoints (FIELDLINE_TEST_HOOKS=1). Never set it in production.
	TestHooks bool
	// Storage is the initial file storage, from the environment. Admins change it afterwards in /ops/ (it is then
	// kept in the database and these values are only used the first time).
	Storage Storage
	// Outbound is the outbound network policy for admin-supplied destinations (webhooks, action targets, URL checks,
	// SMTP, S3 and FTP): FIELDLINE_OUTBOUND_PRIVATE (allow or block loopback and private networks, default allow)
	// and FIELDLINE_OUTBOUND_ALLOW (exceptions when they are blocked). Link-local and cloud metadata addresses are
	// always refused.
	Outbound netguard.Policy
	// TrustedProxies are the reverse proxies whose X-Forwarded-For header is believed when working out a client's
	// address for rate limits (FIELDLINE_TRUSTED_PROXIES: IPs and CIDRs). Empty: the header is ignored.
	TrustedProxies []netip.Prefix
	// Deprecations lists the old JMS_* variables that were still in use (one entry per variable); log them once.
	Deprecations []string
}

// Storage is the initial file storage configuration.
type Storage struct {
	// Backend is "local", "s3" or "ftp". Empty means: s3 when S3_ENDPOINT and S3_BUCKET are set, else local.
	Backend string
	// FilesDir is where the local back-end keeps files (FIELDLINE_FILES_DIR).
	FilesDir string
	// S3 is set when S3_ENDPOINT and S3_BUCKET are both set.
	S3 *S3
	// FTP is set when FTP_HOST is set.
	FTP *FTP
	// PublicURL makes the server's own upload and download URLs absolute (FIELDLINE_PUBLIC_URL); otherwise they are
	// root-relative.
	PublicURL string
}

// S3 is an S3-compatible bucket.
type S3 struct {
	Endpoint        string
	PublicEndpoint  string
	Region          string
	Bucket          string
	AccessKeyID     string
	SecretAccessKey string
	ForcePathStyle  bool
	PresignSeconds  int
}

// FTP is an FTP or FTPS server.
type FTP struct {
	Host     string
	Port     int
	User     string
	Password string
	Dir      string
	// TLS is "none", "explicit" (FTPS, AUTH TLS) or "implicit" (FTPS on a TLS port).
	TLS        string
	SkipVerify bool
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

// legacyPrefix is the variable prefix from before the project was renamed. FIELDLINE_X wins; JMS_X is the fallback.
const legacyPrefix = "JMS_"

// withLegacy makes env answer FIELDLINE_X from the old JMS_X when FIELDLINE_X is not set, and records each old name
// it had to use in used (once per name).
func withLegacy(env Getenv, used *[]string) Getenv {
	seen := map[string]bool{}
	return func(name string) (string, bool) {
		if v, ok := env(name); ok || !strings.HasPrefix(name, "FIELDLINE_") {
			return v, ok
		}
		old := legacyPrefix + strings.TrimPrefix(name, "FIELDLINE_")
		v, ok := env(old)
		if ok && !seen[old] {
			seen[old] = true
			*used = append(*used, fmt.Sprintf("environment variable %s is deprecated; rename it to %s", old, name))
		}
		return v, ok
	}
}

// Load validates like loadConfig: required variables, the port range, and a 32+ character token secret.
func Load(env Getenv) (*Config, error) {
	var deprecations []string
	env = withLegacy(env, &deprecations)
	c := &Config{
		Host:       get(env, "FIELDLINE_HOST", "127.0.0.1"),
		RunWorkers: get(env, "FIELDLINE_RUN_WORKERS", "true") != "false",
		LogLevel:   get(env, "LOG_LEVEL", "info"),
		TestHooks:  get(env, "FIELDLINE_TEST_HOOKS", "") == "1",
	}
	var err error
	if c.DatabaseURL, err = required(env, "DATABASE_URL"); err != nil {
		return nil, err
	}
	if c.TokenSecret, err = required(env, "FIELDLINE_TOKEN_SECRET"); err != nil {
		return nil, err
	}
	port, err := number(env, "FIELDLINE_PORT", strconv.Itoa(PortMin))
	if err != nil {
		return nil, err
	}
	c.Port = int(port)
	ttl, err := number(env, "FIELDLINE_TOKEN_TTL_SECONDS", "3600")
	if err != nil {
		return nil, err
	}
	c.TokenTTLSeconds = int(ttl)
	if c.RefreshTTLDays, err = number(env, "FIELDLINE_REFRESH_TTL_DAYS", "30"); err != nil {
		return nil, err
	}
	if c.Port < PortMin || c.Port > PortMax {
		return nil, fmt.Errorf("FIELDLINE_PORT must be within %d-%d, got %d", PortMin, PortMax, c.Port)
	}
	if !(c.RefreshTTLDays > 0) {
		return nil, fmt.Errorf("FIELDLINE_REFRESH_TTL_DAYS must be a positive number of days")
	}
	if len(c.TokenSecret) < 32 {
		return nil, fmt.Errorf("FIELDLINE_TOKEN_SECRET must be at least 32 characters")
	}
	if c.Outbound, err = outboundFromEnv(env); err != nil {
		return nil, err
	}
	if c.TrustedProxies, err = ParseTrustedProxies(get(env, "FIELDLINE_TRUSTED_PROXIES", "")); err != nil {
		return nil, fmt.Errorf("FIELDLINE_TRUSTED_PROXIES: %w", err)
	}
	c.Storage, err = storageFromEnv(env)
	c.Deprecations = deprecations
	return c, err
}

func outboundFromEnv(env Getenv) (netguard.Policy, error) {
	var p netguard.Policy
	switch mode := strings.ToLower(strings.TrimSpace(get(env, "FIELDLINE_OUTBOUND_PRIVATE", "allow"))); mode {
	case "", "allow":
	case "block":
		p.BlockPrivate = true
	default:
		return p, fmt.Errorf("FIELDLINE_OUTBOUND_PRIVATE must be allow or block, got %q", mode)
	}
	allow, err := netguard.ParseAllow(get(env, "FIELDLINE_OUTBOUND_ALLOW", ""))
	if err != nil {
		return p, fmt.Errorf("FIELDLINE_OUTBOUND_ALLOW: %w", err)
	}
	p.Allow = allow
	return p, nil
}

func storageFromEnv(env Getenv) (Storage, error) {
	st := Storage{
		Backend:   strings.ToLower(get(env, "FIELDLINE_STORAGE", "")),
		FilesDir:  get(env, "FIELDLINE_FILES_DIR", "./data/files"),
		PublicURL: strings.TrimRight(get(env, "FIELDLINE_PUBLIC_URL", ""), "/"),
	}
	switch st.Backend {
	case "", "local", "s3", "ftp":
	default:
		return st, fmt.Errorf("FIELDLINE_STORAGE must be local, s3 or ftp, got %q", st.Backend)
	}
	endpoint, _ := env("S3_ENDPOINT")
	bucket, _ := env("S3_BUCKET")
	if endpoint != "" && bucket != "" {
		presign, err := number(env, "S3_PRESIGN_SECONDS", "900")
		if err != nil {
			return st, err
		}
		st.S3 = &S3{
			Endpoint:        endpoint,
			PublicEndpoint:  get(env, "S3_PUBLIC_ENDPOINT", ""),
			Region:          get(env, "S3_REGION", "us-east-1"),
			Bucket:          bucket,
			AccessKeyID:     get(env, "S3_ACCESS_KEY_ID", ""),
			SecretAccessKey: get(env, "S3_SECRET_ACCESS_KEY", ""),
			ForcePathStyle:  get(env, "S3_FORCE_PATH_STYLE", "true") == "true",
			PresignSeconds:  int(presign),
		}
	}
	if host, _ := env("FTP_HOST"); host != "" {
		port, err := number(env, "FTP_PORT", "21")
		if err != nil {
			return st, err
		}
		st.FTP = &FTP{
			Host: host, Port: int(port), User: get(env, "FTP_USER", "anonymous"), Password: get(env, "FTP_PASSWORD", ""),
			Dir: get(env, "FTP_DIR", "/"), TLS: strings.ToLower(get(env, "FTP_TLS", "none")), SkipVerify: get(env, "FTP_TLS_SKIP_VERIFY", "") == "true",
		}
		switch st.FTP.TLS {
		case "none", "explicit", "implicit":
		default:
			return st, fmt.Errorf("FTP_TLS must be none, explicit or implicit, got %q", st.FTP.TLS)
		}
	}
	if st.Backend == "s3" && st.S3 == nil {
		return st, fmt.Errorf("FIELDLINE_STORAGE=s3 needs S3_ENDPOINT and S3_BUCKET")
	}
	if st.Backend == "ftp" && st.FTP == nil {
		return st, fmt.Errorf("FIELDLINE_STORAGE=ftp needs FTP_HOST")
	}
	return st, nil
}

// ParseTrustedProxies reads a comma- or space-separated list of IP addresses and CIDRs (FIELDLINE_TRUSTED_PROXIES).
func ParseTrustedProxies(s string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, f := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' || r == '\n' }) {
		if strings.Contains(f, "/") {
			p, err := netip.ParsePrefix(f)
			if err != nil {
				return nil, fmt.Errorf("%q is not a valid CIDR", f)
			}
			out = append(out, netip.PrefixFrom(p.Addr().Unmap(), unmapBits(p)).Masked())
			continue
		}
		ip, err := netip.ParseAddr(strings.Trim(f, "[]"))
		if err != nil {
			return nil, fmt.Errorf("%q is not an IP address or CIDR", f)
		}
		ip = ip.Unmap()
		out = append(out, netip.PrefixFrom(ip, ip.BitLen()))
	}
	return out, nil
}

// unmapBits keeps an IPv4-mapped prefix such as ::ffff:10.0.0.0/104 meaningful once its address is unmapped.
func unmapBits(p netip.Prefix) int {
	if p.Addr().Is4In6() {
		if b := p.Bits() - 96; b >= 0 {
			return b
		}
		return 0
	}
	return p.Bits()
}
