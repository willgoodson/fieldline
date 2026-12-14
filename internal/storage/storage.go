// Package storage keeps attachment bytes. A Backend is local disk, an S3-compatible bucket or an FTP/FTPS server.
// The Manager knows which one is active (admins change it at runtime), builds the others on demand so files stored
// earlier stay readable, and signs the short-lived URLs of the server's own upload and download endpoints.
package storage

import (
	"context"
	"errors"
	"io"
	"time"
)

// Backend kinds.
const (
	Local = "local"
	S3    = "s3"
	FTP   = "ftp"
)

// Kinds is every back-end, in the order the settings list them.
var Kinds = []string{Local, S3, FTP}

// ErrNotFound is returned by Open when the object does not exist.
var ErrNotFound = errors.New("storage: object not found")

// Object is what Stat reports.
type Object struct {
	Size        int64
	ContentType string
}

// Backend stores objects by key ("jobs/<job>/<attachment>/<name>").
type Backend interface {
	Kind() string
	// Check makes sure the back-end is ready (creates the directory or bucket) and reachable.
	Check(ctx context.Context) error
	// Put stores the bytes. A partial write must never be visible under key.
	Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) error
	// Open streams an object; ErrNotFound when it does not exist.
	Open(ctx context.Context, key string) (io.ReadCloser, *Object, error)
	// Stat reports an object's size, or nil when it does not exist.
	Stat(ctx context.Context, key string) (*Object, error)
	Remove(ctx context.Context, key string) error
}

// Presigner is implemented by back-ends that let clients upload and download directly (S3). Without it the
// server's own endpoints carry the bytes.
type Presigner interface {
	PresignPut(ctx context.Context, key, contentType string) (url string, ttl time.Duration, err error)
	PresignGet(ctx context.Context, key, downloadName string) (string, error)
}
