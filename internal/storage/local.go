package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
)

// LocalConfig is the local-disk setting.
type LocalConfig struct {
	Dir string `json:"dir"`
}

type localBackend struct{ dir string }

func newLocal(c LocalConfig) (*localBackend, error) {
	if strings.TrimSpace(c.Dir) == "" {
		return nil, errors.New("directory is required")
	}
	abs, err := filepath.Abs(c.Dir)
	if err != nil {
		return nil, err
	}
	return &localBackend{dir: abs}, nil
}

func (l *localBackend) Kind() string { return Local }

func (l *localBackend) Check(context.Context) error { return os.MkdirAll(l.dir, 0o750) }

// path maps a key to a file under dir; keys that would leave it are refused.
func (l *localBackend) path(key string) (string, error) {
	clean := path.Clean("/" + key)
	if clean == "/" || strings.Contains(key, "\x00") {
		return "", fmt.Errorf("invalid storage key %q", key)
	}
	return filepath.Join(l.dir, filepath.FromSlash(clean)), nil
}

var tmpSeq atomic.Uint64

func (l *localBackend) Put(_ context.Context, key string, r io.Reader, _ int64, _ string) error {
	p, err := l.path(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
		return err
	}
	// Written beside the target and renamed, so a half-sent upload is never visible as the object.
	tmp := fmt.Sprintf("%s.part-%d-%d", p, os.Getpid(), tmpSeq.Add(1))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, r)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (l *localBackend) Open(_ context.Context, key string) (io.ReadCloser, *Object, error) {
	p, err := l.path(key)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, ErrNotFound
		}
		return nil, nil, err
	}
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		_ = f.Close()
		return nil, nil, ErrNotFound
	}
	return f, &Object{Size: st.Size()}, nil // *os.File is also an io.ReadSeeker, so downloads support ranges
}

func (l *localBackend) Stat(_ context.Context, key string) (*Object, error) {
	p, err := l.path(key)
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	if st.IsDir() {
		return nil, nil
	}
	return &Object{Size: st.Size()}, nil
}

func (l *localBackend) Remove(_ context.Context, key string) error {
	p, err := l.path(key)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
