package storage

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/willgoodson/fieldline/internal/httpx"
)

// Mount registers the server's own file endpoints. They sit outside the API pipeline (bodies stream, nothing is
// parsed as JSON) and authorize with the signed token in the URL, like presigned S3 URLs:
//
//	PUT /storage/upload/{token}     stores the request body
//	GET /storage/download/{token}   streams the file
func (m *Manager) Mount(rt *httpx.Router, log *slog.Logger) {
	wrap := func(h func(w http.ResponseWriter, r *http.Request) error) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if err := h(w, r); err != nil {
				httpx.WriteError(w, r, log, err)
			}
		})
	}
	rt.Mount(http.MethodPut, "/storage/upload/{token}", wrap(m.handleUpload))
	rt.Mount(http.MethodGet, "/storage/download/{token}", wrap(m.handleDownload))
}

func tokenError(err error) error {
	if errors.Is(err, ErrExpiredToken) {
		return httpx.New(403, "link_expired", "This link has expired. Request a new one from the API.")
	}
	return httpx.New(403, "invalid_link", "This link is not valid.")
}

type countReader struct {
	r io.Reader
	n int64
}

func (c *countReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func (m *Manager) handleUpload(w http.ResponseWriter, r *http.Request) error {
	c, err := m.Verify(r.PathValue("token"), "upload")
	if err != nil {
		return tokenError(err)
	}
	t, ok := Types[c.Type]
	if !ok || c.Size > t.MaxBytes {
		return httpx.Unprocessable("too_large", "this file type is limited to "+strconv.FormatInt(t.MaxBytes, 10)+" bytes")
	}
	if ct := r.Header.Get("Content-Type"); ct != "" {
		if mt, _, _ := mime.ParseMediaType(ct); mt != c.Type {
			return httpx.New(415, "content_type_mismatch", fmt.Sprintf("upload with content-type %s, as declared when the upload was started", c.Type))
		}
	}
	if m.AllowUpload != nil {
		if err := m.AllowUpload(r.Context(), c.Key); err != nil {
			return err
		}
	}
	be, err := m.Backend(r.Context(), c.Backend)
	if err != nil {
		return err
	}
	tooBig := func(err error) error {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return httpx.Unprocessable("size_mismatch", fmt.Sprintf("more than the declared %d bytes were sent; start the upload again", c.Size))
		}
		return err
	}
	br := bufio.NewReaderSize(http.MaxBytesReader(w, r.Body, c.Size+1), HeadBytes)
	head, err := br.Peek(HeadBytes)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, bufio.ErrBufferFull) {
		if e := tooBig(err); e != err {
			return e
		}
		return httpx.BadRequest("upload_interrupted", "the upload was interrupted")
	}
	if err := CheckContent(c.Type, head); err != nil {
		return httpx.Unprocessable("content_mismatch", "The file's content is not a "+c.Type+": "+strings.TrimPrefix(err.Error(), ErrContent.Error()+" "))
	}
	cr := &countReader{r: br}
	if err := be.Put(r.Context(), c.Key, cr, c.Size, c.Type); err != nil {
		if e := tooBig(err); e != err {
			return e
		}
		return err
	}
	if cr.n != c.Size {
		_ = be.Remove(r.Context(), c.Key)
		return httpx.Unprocessable("size_mismatch", fmt.Sprintf("uploaded %d bytes but declared %d; upload again", cr.n, c.Size))
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (m *Manager) handleDownload(w http.ResponseWriter, r *http.Request) error {
	c, err := m.Verify(r.PathValue("token"), "download")
	if err != nil {
		return tokenError(err)
	}
	be, err := m.Backend(r.Context(), c.Backend)
	if err != nil {
		return err
	}
	rc, obj, err := be.Open(r.Context(), c.Key)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return httpx.NotFound("File")
		}
		return err
	}
	defer rc.Close()
	h := w.Header()
	h.Set("Content-Type", c.Type)
	h.Set("Content-Disposition", ContentDisposition(c.Name))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	h.Set("Cache-Control", "private, max-age=300")
	if rs, ok := rc.(io.ReadSeeker); ok {
		http.ServeContent(w, r, "", time.Time{}, rs) // ranges and conditional requests
		return nil
	}
	h.Set("Content-Length", strconv.FormatInt(obj.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, rc)
	return nil
}

// ContentDisposition is an attachment header that saves under name, safe against odd characters.
func ContentDisposition(name string) string {
	if name == "" {
		name = "file"
	}
	safe := strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' {
			return '_'
		}
		return r
	}, name)
	return `attachment; filename="` + safe + `"; filename*=UTF-8''` + url.PathEscape(name)
}
