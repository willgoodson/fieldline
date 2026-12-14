package storage_test

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/willgoodson/fieldline/internal/storage"
	"github.com/willgoodson/fieldline/internal/storage/ftptest"
)

func TestCheckContent(t *testing.T) {
	zipHead := append([]byte("PK\x03\x04\x14\x00\x00\x00"), []byte("[Content_Types].xml")...)
	cases := []struct {
		name, ct string
		head     []byte
		ok       bool
	}{
		{"jpeg", "image/jpeg", []byte("\xff\xd8\xff\xe0JFIF"), true},
		{"jpeg that is text", "image/jpeg", []byte("fake-jpeg"), false},
		{"png", "image/png", []byte("\x89PNG\r\n\x1a\nrest"), true},
		{"heic", "image/heic", []byte("\x00\x00\x00\x18ftypheic\x00\x00"), true},
		{"heic wrong brand", "image/heic", []byte("\x00\x00\x00\x18ftypmp42\x00\x00"), false},
		{"pdf", "application/pdf", []byte("%PDF-1.7\n"), true},
		{"pdf that is html", "application/pdf", []byte("<html>"), false},
		{"docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", zipHead, true},
		{"xlsx that is a bare zip", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", []byte("PK\x03\x04abc"), false},
		{"csv", "text/csv", []byte("a,b\n1,2\n"), true},
		{"csv with binary", "text/csv", []byte("a,b\x00\x01"), false},
		{"text that is html", "text/plain", []byte("  <!DOCTYPE html><html>"), false},
		{"exe as pdf", "application/pdf", []byte("MZ\x90\x00"), false},
		{"empty", "text/plain", nil, false},
		{"unknown type", "application/x-msdownload", []byte("MZ"), false},
	}
	for _, c := range cases {
		if err := storage.CheckContent(c.ct, c.head); (err == nil) != c.ok {
			t.Errorf("%s: got err=%v, want ok=%v", c.name, err, c.ok)
		}
	}
}

// exercise runs the Backend contract.
func exercise(t *testing.T, b storage.Backend) {
	t.Helper()
	ctx := context.Background()
	if err := b.Check(ctx); err != nil {
		t.Fatalf("check: %v", err)
	}
	key := "jobs/job_1/att_1/photo.jpg"
	if o, err := b.Stat(ctx, key); err != nil || o != nil {
		t.Fatalf("stat before put = %v, %v", o, err)
	}
	if _, _, err := b.Open(ctx, key); err != storage.ErrNotFound {
		t.Fatalf("open missing = %v", err)
	}
	data := []byte(strings.Repeat("0123456789", 5000))
	if err := b.Put(ctx, key, bytes.NewReader(data), int64(len(data)), "image/jpeg"); err != nil {
		t.Fatalf("put: %v", err)
	}
	if o, err := b.Stat(ctx, key); err != nil || o == nil || o.Size != int64(len(data)) {
		t.Fatalf("stat = %v, %v", o, err)
	}
	rc, o, err := b.Open(ctx, key)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	got, _ := io.ReadAll(rc)
	rc.Close()
	if !bytes.Equal(got, data) || o.Size != int64(len(data)) {
		t.Fatalf("read back %d bytes (size %d), want %d", len(got), o.Size, len(data))
	}
	if err := b.Remove(ctx, key); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if err := b.Remove(ctx, key); err != nil {
		t.Fatalf("removing a missing object should succeed: %v", err)
	}
	if o, _ := b.Stat(ctx, key); o != nil {
		t.Fatal("still there after remove")
	}
}

func TestLocal(t *testing.T) {
	dir := t.TempDir()
	b, err := storage.NewLocalForTest(dir)
	if err != nil {
		t.Fatal(err)
	}
	exercise(t, b)
	// Keys cannot climb out of the directory.
	if err := b.Put(context.Background(), "../escape.txt", strings.NewReader("x"), 1, ""); err != nil {
		t.Fatal(err) // "../escape.txt" is cleaned to "escape.txt" inside dir
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(dir), "escape.txt")); err == nil {
		t.Fatal("wrote outside the data directory")
	}
	if _, err := os.Stat(filepath.Join(dir, "escape.txt")); err != nil {
		t.Fatalf("expected the cleaned key inside the directory: %v", err)
	}
}

func TestFTP(t *testing.T) {
	root := t.TempDir()
	srv, err := ftptest.Start(root, 57345, "57346-57349", "fieldline", "ftp-test-pass")
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Shutdown()
	b, err := storage.NewFTPForTest(storage.FTPConfig{Host: "127.0.0.1", Port: 57345, User: "fieldline", Password: "ftp-test-pass", Dir: "/files", TLS: "none"})
	if err != nil {
		t.Fatal(err)
	}
	exercise(t, b)
	if _, err := storage.NewFTPForTest(storage.FTPConfig{Host: ""}); err == nil {
		t.Fatal("empty host accepted")
	}
	bad, _ := storage.NewFTPForTest(storage.FTPConfig{Host: "127.0.0.1", Port: 57345, User: "fieldline", Password: "wrong", Dir: "/files"})
	if err := bad.Check(context.Background()); err == nil {
		t.Fatal("wrong password accepted")
	}
}
