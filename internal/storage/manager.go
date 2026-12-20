package storage

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/willgoodson/fieldline/internal/config"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/netguard"
)

// Mask is what the API shows in place of a stored credential. Sending it back keeps the stored value.
const Mask = "********"

// Configs is the settings of every back-end. All three are kept so switching back needs no re-entry and files
// stored in an earlier back-end stay readable.
type Configs struct {
	Local *LocalConfig `json:"local,omitempty"`
	S3    *S3Config    `json:"s3,omitempty"`
	FTP   *FTPConfig   `json:"ftp,omitempty"`
}

// secretFields are the credentials inside each back-end's JSON, encrypted at rest and masked in the API.
var secretFields = map[string][]string{S3: {"accessKeyId", "secretAccessKey"}, FTP: {"password"}}

// Manager holds the active back-end and builds any other one on demand.
type Manager struct {
	// AllowUpload, when set, is asked before the server's upload endpoint writes a key, so a link cannot be replayed
	// over a file that is already stored.
	AllowUpload func(ctx context.Context, key string) error

	pool      *db.Pool
	log       *slog.Logger
	dataKey   []byte // encrypts credentials in the database
	signKey   []byte // signs upload and download URLs
	publicURL string
	defaults  Configs

	mu       sync.RWMutex
	version  int
	active   string
	cfgs     Configs
	updated  time.Time
	updateBy string
	backends map[string]Backend
	loadErrs map[string]error
}

// NewManager loads the settings, creating them from the environment on first start. The settings table must exist.
func NewManager(ctx context.Context, pool *db.Pool, tokenSecret string, env config.Storage, log *slog.Logger) (*Manager, error) {
	m := &Manager{pool: pool, log: log, dataKey: deriveKey(tokenSecret, "fieldline/storage-settings/v1"),
		signKey: deriveKey(tokenSecret, "fieldline/storage-url/v1"), publicURL: env.PublicURL}
	m.defaults.Local = &LocalConfig{Dir: env.FilesDir}
	if env.S3 != nil {
		m.defaults.S3 = &S3Config{Endpoint: env.S3.Endpoint, PublicEndpoint: env.S3.PublicEndpoint, Region: env.S3.Region, Bucket: env.S3.Bucket,
			AccessKeyID: env.S3.AccessKeyID, SecretAccessKey: env.S3.SecretAccessKey, ForcePathStyle: env.S3.ForcePathStyle, PresignSeconds: env.S3.PresignSeconds}
	}
	if env.FTP != nil {
		m.defaults.FTP = &FTPConfig{Host: env.FTP.Host, Port: env.FTP.Port, User: env.FTP.User, Password: env.FTP.Password, Dir: env.FTP.Dir, TLS: env.FTP.TLS, SkipVerify: env.FTP.SkipVerify}
	}
	active := env.Backend
	if active == "" {
		active = Local
		if env.S3 != nil {
			active = S3
		}
	}
	raw, err := m.encode(m.defaults)
	if err != nil {
		return nil, err
	}
	if _, err := pool.Exec(ctx, `INSERT INTO file_storage_settings (id, active, configs) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING`, active, raw); err != nil {
		return nil, err
	}
	if err := m.load(ctx); err != nil {
		return nil, err
	}
	return m, nil
}

// encode renders the configs as JSON with credentials encrypted.
func (m *Manager) encode(c Configs) ([]byte, error) {
	b, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	var top map[string]map[string]any
	if err := json.Unmarshal(b, &top); err != nil {
		return nil, err
	}
	for kind, fields := range secretFields {
		for _, f := range fields {
			if v, ok := top[kind][f].(string); ok && v != "" {
				if top[kind][f], err = seal(m.dataKey, v); err != nil {
					return nil, err
				}
			}
		}
	}
	return json.Marshal(top)
}

// decode reverses encode. A credential that cannot be decrypted is reported for its back-end only.
func (m *Manager) decode(raw []byte) (Configs, map[string]error) {
	var c Configs
	errs := map[string]error{}
	var top map[string]map[string]any
	if err := json.Unmarshal(raw, &top); err != nil {
		return c, map[string]error{Local: err}
	}
	for kind, fields := range secretFields {
		for _, f := range fields {
			if v, ok := top[kind][f].(string); ok && v != "" {
				plain, err := unseal(m.dataKey, v)
				if err != nil {
					errs[kind] = err
					top[kind][f] = ""
					continue
				}
				top[kind][f] = plain
			}
		}
	}
	b, _ := json.Marshal(top)
	_ = json.Unmarshal(b, &c)
	return c, errs
}

func (m *Manager) load(ctx context.Context) error {
	var active, updatedBy string
	var raw []byte
	var version int
	var updated time.Time
	var by *string
	if err := m.pool.QueryRow(ctx, `SELECT active, configs, version, updated_at, updated_by FROM file_storage_settings WHERE id = 1`).Scan(&active, &raw, &version, &updated, &by); err != nil {
		return err
	}
	if by != nil {
		updatedBy = *by
	}
	cfgs, errs := m.decode(raw)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.active, m.cfgs, m.version, m.updated, m.updateBy = active, cfgs, version, updated, updatedBy
	m.backends = map[string]Backend{}
	m.loadErrs = errs
	return nil
}

// refresh reloads when another server process saved new settings.
func (m *Manager) refresh(ctx context.Context) {
	var v int
	if err := m.pool.QueryRow(ctx, `SELECT version FROM file_storage_settings WHERE id = 1`).Scan(&v); err != nil {
		return
	}
	m.mu.RLock()
	same := v == m.version
	m.mu.RUnlock()
	if !same {
		if err := m.load(ctx); err != nil {
			m.log.Warn("storage settings reload failed", "err", err)
		}
	}
}

// build makes a back-end from its settings.
func build(kind string, c Configs) (Backend, error) {
	switch kind {
	case Local:
		if c.Local == nil {
			return nil, errors.New("local storage is not configured")
		}
		return newLocal(*c.Local)
	case S3:
		if c.S3 == nil {
			return nil, errors.New("S3 storage is not configured")
		}
		return newS3(*c.S3)
	case FTP:
		if c.FTP == nil {
			return nil, errors.New("FTP storage is not configured")
		}
		return newFTP(*c.FTP)
	}
	return nil, fmt.Errorf("unknown storage back-end %q", kind)
}

func unavailable(kind string, err error) error {
	return httpx.New(503, "storage_unavailable", fmt.Sprintf("%s storage is not available: %v", kind, err))
}

// Backend returns the named back-end (for a file that was stored there).
func (m *Manager) Backend(ctx context.Context, kind string) (Backend, error) {
	m.refresh(ctx)
	m.mu.Lock()
	defer m.mu.Unlock()
	if b, ok := m.backends[kind]; ok {
		return b, nil
	}
	if err := m.loadErrs[kind]; err != nil {
		return nil, unavailable(kind, err)
	}
	b, err := build(kind, m.cfgs)
	if err != nil {
		return nil, unavailable(kind, err)
	}
	m.backends[kind] = b
	return b, nil
}

// Active is where new files go.
func (m *Manager) Active(ctx context.Context) (string, Backend, error) {
	m.refresh(ctx)
	m.mu.RLock()
	kind := m.active
	m.mu.RUnlock()
	b, err := m.Backend(ctx, kind)
	return kind, b, err
}

// ---------------------------------------------------------------------------
// Settings as the API shows them
// ---------------------------------------------------------------------------

// View is the settings with every credential masked.
type View struct {
	Active         string     `json:"active"`
	Local          LocalView  `json:"local"`
	S3             S3View     `json:"s3"`
	FTP            FTPView    `json:"ftp"`
	UpdatedAt      string     `json:"updatedAt"`
	UpdatedBy      *string    `json:"updatedBy"`
	MaxUploadBytes int64      `json:"maxUploadBytes"`
	Limits         []TypeView `json:"limits"`
}

// TypeView is one accepted content type and its size limit.
type TypeView struct {
	ContentType string `json:"contentType"`
	MaxBytes    int64  `json:"maxBytes"`
}

// LocalView is the local-disk setting.
type LocalView struct {
	Dir string `json:"dir"`
}

// S3View is the S3 setting; accessKeyId and secretAccessKey are Mask when set, "" when not.
type S3View struct {
	Configured      bool   `json:"configured"`
	Endpoint        string `json:"endpoint"`
	PublicEndpoint  string `json:"publicEndpoint"`
	Region          string `json:"region"`
	Bucket          string `json:"bucket"`
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
	ForcePathStyle  bool   `json:"forcePathStyle"`
	PresignSeconds  int    `json:"presignSeconds"`
}

// FTPView is the FTP setting; password is Mask when set, "" when not.
type FTPView struct {
	Configured bool   `json:"configured"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	User       string `json:"user"`
	Password   string `json:"password"`
	Dir        string `json:"dir"`
	TLS        string `json:"tls"`
	SkipVerify bool   `json:"skipVerify"`
}

func masked(s string) string {
	if s == "" {
		return ""
	}
	return Mask
}

// View is the current settings, masked.
func (m *Manager) View(ctx context.Context) View {
	m.refresh(ctx)
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.viewOf(m.active, m.cfgs, m.updated, m.updateBy)
}

func (m *Manager) viewOf(active string, c Configs, updated time.Time, by string) View {
	v := View{Active: active, UpdatedAt: httpx.ISOTime(updated), MaxUploadBytes: MaxUpload,
		Local: LocalView{Dir: m.defaults.Local.Dir},
		S3:    S3View{Region: "us-east-1", ForcePathStyle: true, PresignSeconds: 900},
		FTP:   FTPView{Port: 21, User: "", Dir: "/fieldline", TLS: "none"}}
	if by != "" {
		v.UpdatedBy = &by
	}
	if c.Local != nil {
		v.Local.Dir = c.Local.Dir
	}
	if s := c.S3; s != nil {
		v.S3 = S3View{Configured: s.Endpoint != "" && s.Bucket != "", Endpoint: s.Endpoint, PublicEndpoint: s.PublicEndpoint, Region: s.Region, Bucket: s.Bucket,
			AccessKeyID: masked(s.AccessKeyID), SecretAccessKey: masked(s.SecretAccessKey), ForcePathStyle: s.ForcePathStyle, PresignSeconds: s.PresignSeconds}
	}
	if f := c.FTP; f != nil {
		v.FTP = FTPView{Configured: f.Host != "", Host: f.Host, Port: f.Port, User: f.User, Password: masked(f.Password), Dir: f.Dir, TLS: f.TLS, SkipVerify: f.SkipVerify}
	}
	for ct, t := range Types {
		v.Limits = append(v.Limits, TypeView{ct, t.MaxBytes})
	}
	sortLimits(v.Limits)
	return v
}

// Update changes the settings. `patch` has any of local, s3, ftp (each merged over what is stored: omitted fields
// and credentials sent as Mask keep their value, "" clears one) and active. Making a different back-end active, or
// changing the active one's settings, first runs the connection test and refuses on failure.
func (m *Manager) Update(ctx context.Context, patch map[string]json.RawMessage, actor string) (View, error) {
	m.refresh(ctx)
	m.mu.RLock()
	cur, active := m.cfgs, m.active
	m.mu.RUnlock()
	next := cur
	merge := func(name string, dst any, kind string) error {
		raw, ok := patch[name]
		if !ok || string(raw) == "null" {
			return nil
		}
		var in map[string]any
		if err := json.Unmarshal(raw, &in); err != nil {
			return httpx.BadRequest("invalid_storage", name+" must be an object")
		}
		if kind == FTP && cur.FTP != nil {
			if err := checkFTPReuse(*cur.FTP, in); err != nil {
				return err
			}
		}
		// Credentials sent back as the mask are left as stored.
		for _, f := range secretFields[kind] {
			if v, _ := in[f].(string); v == Mask {
				delete(in, f)
			}
		}
		b, _ := json.Marshal(in)
		dec := json.NewDecoder(bytes.NewReader(b))
		dec.DisallowUnknownFields()
		if err := dec.Decode(dst); err != nil {
			return httpx.Unprocessable("invalid_storage", name+": "+err.Error())
		}
		return nil
	}
	if cur.Local != nil {
		l := *cur.Local
		next.Local = &l
	} else {
		next.Local = &LocalConfig{}
	}
	if cur.S3 != nil {
		s := *cur.S3
		next.S3 = &s
	} else {
		next.S3 = &S3Config{Region: "us-east-1", ForcePathStyle: true, PresignSeconds: 900}
	}
	if cur.FTP != nil {
		f := *cur.FTP
		next.FTP = &f
	} else {
		next.FTP = &FTPConfig{Port: 21, TLS: "none", Dir: "/fieldline"}
	}
	if err := merge("local", next.Local, Local); err != nil {
		return View{}, err
	}
	if err := merge("s3", next.S3, S3); err != nil {
		return View{}, err
	}
	if err := merge("ftp", next.FTP, FTP); err != nil {
		return View{}, err
	}
	newActive := active
	if raw, ok := patch["active"]; ok {
		if err := json.Unmarshal(raw, &newActive); err != nil || (newActive != Local && newActive != S3 && newActive != FTP) {
			return View{}, httpx.BadRequest("invalid_storage", "active must be local, s3 or ftp")
		}
	}
	// Each back-end that was touched or is becoming active must at least be valid.
	for _, k := range Kinds {
		_, touched := patch[k]
		if touched || k == newActive {
			if _, err := build(k, next); err != nil {
				return View{}, httpx.Unprocessable("invalid_storage", fmt.Sprintf("%s: %v", k, err))
			}
		}
	}
	_, touchedActive := patch[newActive]
	if newActive != active || touchedActive {
		if res := m.run(ctx, newActive, next); !res.OK {
			return View{}, httpx.Unprocessable("storage_test_failed", fmt.Sprintf("%s storage did not pass the connection test: %s", newActive, res.Message))
		}
	}
	raw, err := m.encode(next)
	if err != nil {
		return View{}, err
	}
	if _, err := m.pool.Exec(ctx, `UPDATE file_storage_settings SET active = $1, configs = $2, version = version + 1, updated_at = now(), updated_by = $3 WHERE id = 1`, newActive, raw, actor); err != nil {
		return View{}, err
	}
	if err := m.load(ctx); err != nil {
		return View{}, err
	}
	return m.View(ctx), nil
}

// TestResult is the outcome of a connection test.
type TestResult struct {
	OK         bool   `json:"ok"`
	Backend    string `json:"backend"`
	Message    string `json:"message"`
	DurationMs int64  `json:"durationMs"`
}

// Test writes, reads and deletes a small file in `kind`, using the stored settings with `draft` (if any) merged over
// them, so a form can be tested before it is saved.
func (m *Manager) Test(ctx context.Context, kind string, draft json.RawMessage) (TestResult, error) {
	m.refresh(ctx)
	m.mu.RLock()
	cfgs := m.cfgs
	m.mu.RUnlock()
	if kind != Local && kind != S3 && kind != FTP {
		return TestResult{}, httpx.BadRequest("invalid_storage", "backend must be local, s3 or ftp")
	}
	if len(draft) > 0 && string(draft) != "null" {
		var err error
		if cfgs, err = mergeDraft(cfgs, kind, draft); err != nil {
			return TestResult{}, err
		}
	}
	return m.run(ctx, kind, cfgs), nil
}

func mergeDraft(c Configs, kind string, raw json.RawMessage) (Configs, error) {
	var in map[string]any
	if err := json.Unmarshal(raw, &in); err != nil {
		return c, httpx.BadRequest("invalid_storage", "config must be an object")
	}
	if kind == FTP && c.FTP != nil {
		if err := checkFTPReuse(*c.FTP, in); err != nil {
			return c, err
		}
	}
	for _, f := range secretFields[kind] {
		if v, _ := in[f].(string); v == Mask {
			delete(in, f)
		}
	}
	b, _ := json.Marshal(in)
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var err error
	switch kind {
	case Local:
		v := LocalConfig{}
		if c.Local != nil {
			v = *c.Local
		}
		if err = dec.Decode(&v); err == nil {
			c.Local = &v
		}
	case S3:
		v := S3Config{Region: "us-east-1", ForcePathStyle: true, PresignSeconds: 900}
		if c.S3 != nil {
			v = *c.S3
		}
		if err = dec.Decode(&v); err == nil {
			c.S3 = &v
		}
	case FTP:
		v := FTPConfig{Port: 21, TLS: "none", Dir: "/fieldline"}
		if c.FTP != nil {
			v = *c.FTP
		}
		if err = dec.Decode(&v); err == nil {
			c.FTP = &v
		}
	}
	if err != nil {
		return c, httpx.Unprocessable("invalid_storage", "config: "+err.Error())
	}
	return c, nil
}

// checkFTPReuse refuses to send the saved password anywhere new: FTP transmits it, so a change of server or
// encryption needs it typed again.
func checkFTPReuse(stored FTPConfig, in map[string]any) error {
	if stored.Password == "" {
		return nil
	}
	if v, ok := in["password"].(string); ok && v != Mask {
		return nil
	}
	changed := func(name string, old any) bool {
		v, ok := in[name]
		return ok && fmt.Sprint(v) != fmt.Sprint(old)
	}
	if changed("host", stored.Host) || changed("port", stored.Port) || changed("tls", stored.TLS) || changed("skipVerify", stored.SkipVerify) {
		return httpx.Unprocessable("password_required", "ftp: enter the password again to change the server or its encryption")
	}
	return nil
}

// run is the connection test: ready, write, read back, delete.
func (m *Manager) run(ctx context.Context, kind string, c Configs) (res TestResult) {
	start := time.Now()
	res.Backend = kind
	secrets := []string{}
	if c.S3 != nil {
		secrets = append(secrets, c.S3.AccessKeyID, c.S3.SecretAccessKey)
	}
	if c.FTP != nil {
		secrets = append(secrets, c.FTP.Password)
	}
	defer func() {
		for _, s := range secrets {
			if len(s) >= 4 {
				res.Message = strings.ReplaceAll(res.Message, s, Mask)
			}
		}
		res.DurationMs = time.Since(start).Milliseconds()
	}()
	fail := func(step string, err error) TestResult {
		if b, ok := netguard.AsBlocked(err); ok {
			res.Message = fmt.Sprintf("%s failed: %s", step, b.Error())
		} else {
			res.Message = fmt.Sprintf("%s failed: %v", step, err)
		}
		return res
	}
	b, err := build(kind, c)
	if err != nil {
		return fail("Settings", err)
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := b.Check(ctx); err != nil {
		return fail("Connecting", err)
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	key := ".fieldline-test/" + hex.EncodeToString(rnd[:]) + ".txt"
	payload := []byte("fieldline storage test " + time.Now().UTC().Format(time.RFC3339))
	if err := b.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "text/plain"); err != nil {
		return fail("Writing a test file", err)
	}
	rc, obj, err := b.Open(ctx, key)
	if err != nil {
		_ = b.Remove(ctx, key)
		return fail("Reading the test file", err)
	}
	got, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil || !bytes.Equal(got, payload) || (obj != nil && obj.Size != int64(len(payload))) {
		_ = b.Remove(ctx, key)
		if err == nil {
			err = errors.New("the bytes read back differ from what was written")
		}
		return fail("Reading the test file", err)
	}
	if err := b.Remove(ctx, key); err != nil {
		return fail("Deleting the test file", err)
	}
	if o, err := b.Stat(ctx, key); err != nil || o != nil {
		if err == nil {
			err = errors.New("the file is still there")
		}
		return fail("Deleting the test file", err)
	}
	res.OK = true
	res.Message = "Wrote, read back and deleted a test file."
	return res
}
