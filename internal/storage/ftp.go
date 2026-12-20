package storage

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/textproto"
	"path"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jlaffaye/ftp"

	"github.com/willgoodson/fieldline/internal/netguard"
)

// FTPConfig is an FTP or FTPS server. The Fieldline server streams every upload and download through it.
type FTPConfig struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user"`
	Password string `json:"password"`
	// Dir is the folder files go under on the server.
	Dir string `json:"dir"`
	// TLS is "none", "explicit" (FTPS, AUTH TLS on the normal port) or "implicit" (FTPS on a TLS-only port).
	TLS string `json:"tls"`
	// SkipVerify accepts any certificate, for self-signed servers.
	SkipVerify bool `json:"skipVerify"`
}

type ftpBackend struct{ cfg FTPConfig }

func newFTP(c FTPConfig) (*ftpBackend, error) {
	if strings.TrimSpace(c.Host) == "" {
		return nil, errors.New("host is required")
	}
	if c.Port == 0 {
		c.Port = 21
	}
	if c.Port < 1 || c.Port > 65535 {
		return nil, errors.New("port must be 1-65535")
	}
	switch c.TLS {
	case "":
		c.TLS = "none"
	case "none", "explicit", "implicit":
	default:
		return nil, errors.New("tls must be none, explicit or implicit")
	}
	if c.User == "" {
		c.User = "anonymous"
	}
	c.Dir = "/" + strings.Trim(path.Clean("/"+c.Dir), "/")
	return &ftpBackend{cfg: c}, nil
}

func (f *ftpBackend) Kind() string { return FTP }

// conn is one logged-in connection; every operation opens its own, which keeps this robust against idle timeouts.
func (f *ftpBackend) conn(ctx context.Context) (*ftp.ServerConn, error) {
	// The FTP server is admin-supplied: its control and data connections go through netguard's dialer (no link-local
	// or cloud metadata addresses, and no private networks with FIELDLINE_OUTBOUND_PRIVATE=block). A passive-mode
	// answer pointing the data connection elsewhere is checked too.
	opts := []ftp.DialOption{ftp.DialWithDialer(*netguard.DialerFor(f.cfg.Host, 20*time.Second)), ftp.DialWithContext(ctx)}
	if f.cfg.TLS != "none" {
		tc := &tls.Config{ServerName: f.cfg.Host, InsecureSkipVerify: f.cfg.SkipVerify, MinVersion: tls.VersionTLS12} //nolint:gosec // admin-chosen for self-signed servers
		if f.cfg.TLS == "implicit" {
			opts = append(opts, ftp.DialWithTLS(tc))
		} else {
			opts = append(opts, ftp.DialWithExplicitTLS(tc))
		}
	}
	c, err := ftp.Dial(net.JoinHostPort(f.cfg.Host, strconv.Itoa(f.cfg.Port)), opts...)
	if err != nil {
		return nil, err
	}
	if err := c.Login(f.cfg.User, f.cfg.Password); err != nil {
		_ = c.Quit()
		return nil, err
	}
	return c, nil
}

func (f *ftpBackend) remote(key string) (string, error) {
	clean := path.Clean("/" + key)
	if clean == "/" || strings.Contains(key, "\x00") {
		return "", fmt.Errorf("invalid storage key %q", key)
	}
	return path.Join(f.cfg.Dir, clean), nil
}

// mkdirs creates every missing folder down to dir (errors for folders that already exist are expected).
func mkdirs(c *ftp.ServerConn, dir string) {
	cur := ""
	for _, seg := range strings.Split(strings.Trim(dir, "/"), "/") {
		if seg == "" {
			continue
		}
		cur += "/" + seg
		_ = c.MakeDir(cur)
	}
}

func (f *ftpBackend) Check(ctx context.Context) error {
	c, err := f.conn(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = c.Quit() }()
	mkdirs(c, f.cfg.Dir)
	return nil
}

var ftpSeq atomic.Uint64

func (f *ftpBackend) Put(ctx context.Context, key string, r io.Reader, _ int64, _ string) error {
	p, err := f.remote(key)
	if err != nil {
		return err
	}
	c, err := f.conn(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = c.Quit() }()
	mkdirs(c, path.Dir(p))
	// Uploaded under a temporary name and renamed, so a half-sent upload is never visible as the object.
	tmp := fmt.Sprintf("%s.part-%d", p, ftpSeq.Add(1))
	if err := c.Stor(tmp, r); err != nil {
		_ = c.Delete(tmp)
		return err
	}
	if err := c.Rename(tmp, p); err != nil {
		_ = c.Delete(tmp)
		return err
	}
	return nil
}

func isMissing(err error) bool {
	var te *textproto.Error
	return errors.As(err, &te) && (te.Code == ftp.StatusFileUnavailable || te.Code == 450)
}

func statOn(c *ftp.ServerConn, p string) (*Object, error) {
	n, err := c.FileSize(p)
	if err == nil {
		return &Object{Size: n}, nil
	}
	if isMissing(err) {
		return nil, nil
	}
	// A server without SIZE: look the file up in its folder.
	entries, lerr := c.List(path.Dir(p))
	if lerr != nil {
		if isMissing(lerr) {
			return nil, nil
		}
		return nil, err
	}
	for _, e := range entries {
		if e.Name == path.Base(p) && e.Type == ftp.EntryTypeFile {
			return &Object{Size: int64(e.Size)}, nil
		}
	}
	return nil, nil
}

func (f *ftpBackend) Stat(ctx context.Context, key string) (*Object, error) {
	p, err := f.remote(key)
	if err != nil {
		return nil, err
	}
	c, err := f.conn(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = c.Quit() }()
	return statOn(c, p)
}

type ftpReader struct {
	resp *ftp.Response
	c    *ftp.ServerConn
}

func (r *ftpReader) Read(b []byte) (int, error) { return r.resp.Read(b) }
func (r *ftpReader) Close() error {
	err := r.resp.Close()
	_ = r.c.Quit()
	return err
}

func (f *ftpBackend) Open(ctx context.Context, key string) (io.ReadCloser, *Object, error) {
	p, err := f.remote(key)
	if err != nil {
		return nil, nil, err
	}
	c, err := f.conn(ctx)
	if err != nil {
		return nil, nil, err
	}
	obj, err := statOn(c, p)
	if err != nil || obj == nil {
		_ = c.Quit()
		if err == nil {
			err = ErrNotFound
		}
		return nil, nil, err
	}
	resp, err := c.Retr(p)
	if err != nil {
		_ = c.Quit()
		if isMissing(err) {
			return nil, nil, ErrNotFound
		}
		return nil, nil, err
	}
	return &ftpReader{resp: resp, c: c}, obj, nil
}

func (f *ftpBackend) Remove(ctx context.Context, key string) error {
	p, err := f.remote(key)
	if err != nil {
		return err
	}
	c, err := f.conn(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = c.Quit() }()
	if err := c.Delete(p); err != nil && !isMissing(err) {
		return err
	}
	return nil
}
