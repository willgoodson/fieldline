package storage

import (
	"bytes"
	"errors"
	"fmt"
	"unicode/utf8"
)

// HeadBytes is how much of a file is read to check its content against its declared type.
const HeadBytes = 64 * 1024

const mb = 1024 * 1024

// FileType is one accepted kind of file: its size limit and a check that the bytes really are that kind.
type FileType struct {
	MaxBytes int64
	Group    string // "image", "document", "text" or "other", for messages
	check    func(head []byte) bool
}

// Types is every accepted content type (field evidence: photos, documents, drawings, KML/KMZ, CAD, spreadsheets).
var Types = map[string]FileType{
	"image/jpeg": {30 * mb, "image", prefix("\xff\xd8\xff")},
	"image/png":  {30 * mb, "image", prefix("\x89PNG\r\n\x1a\n")},
	"image/webp": {30 * mb, "image", func(h []byte) bool { return len(h) > 12 && string(h[:4]) == "RIFF" && string(h[8:12]) == "WEBP" }},
	"image/gif":  {30 * mb, "image", prefix("GIF87a", "GIF89a")},
	"image/tiff": {60 * mb, "image", prefix("II*\x00", "MM\x00*")},
	"image/heic": {30 * mb, "image", isHEIF},
	"image/heif": {30 * mb, "image", isHEIF},

	"application/pdf": {50 * mb, "document", func(h []byte) bool { return bytes.Contains(h[:min(len(h), 1024)], []byte("%PDF-")) }},
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document":   {25 * mb, "document", isOOXML},
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":         {25 * mb, "document", isOOXML},
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": {50 * mb, "document", isOOXML},
	"application/msword":                   {25 * mb, "document", isOLE},
	"application/vnd.ms-excel":             {25 * mb, "document", isOLE},
	"text/csv":                             {10 * mb, "text", isText},
	"text/plain":                           {10 * mb, "text", isText},
	"application/vnd.google-earth.kml+xml": {25 * mb, "text", isText},
	"application/vnd.google-earth.kmz":     {50 * mb, "other", prefix("PK\x03\x04")},
	"image/vnd.dxf":                        {100 * mb, "other", isText},
	"application/dxf":                      {100 * mb, "other", isText},
	"image/vnd.dwg":                        {100 * mb, "other", prefix("AC10", "AC1.", "AC2", "AC30", "AC4")},
	"application/acad":                     {100 * mb, "other", prefix("AC10", "AC1.", "AC2", "AC30", "AC4")},
	"application/zip":                      {100 * mb, "other", prefix("PK\x03\x04")},
}

// MaxUpload is the largest size any type accepts.
const MaxUpload = 100 * mb

func prefix(ps ...string) func([]byte) bool {
	return func(h []byte) bool {
		for _, p := range ps {
			if bytes.HasPrefix(h, []byte(p)) {
				return true
			}
		}
		return false
	}
}

// isHEIF: an ISO base media file whose first box is "ftyp" with a HEIF brand.
func isHEIF(h []byte) bool {
	if len(h) < 12 || string(h[4:8]) != "ftyp" {
		return false
	}
	switch string(h[8:12]) {
	case "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "heif":
		return true
	}
	return false
}

// isOOXML: a zip whose package carries [Content_Types].xml (every Office Open XML file does).
func isOOXML(h []byte) bool {
	return bytes.HasPrefix(h, []byte("PK\x03\x04")) && bytes.Contains(h[:min(len(h), 8192)], []byte("[Content_Types].xml"))
}

// isOLE: the legacy Office compound file header.
func isOLE(h []byte) bool { return bytes.HasPrefix(h, []byte("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")) }

// isText: readable text: no NUL bytes, valid UTF-8 (a character cut off at the end of the sample is fine), and not
// an HTML page that a browser might run.
func isText(h []byte) bool {
	if bytes.IndexByte(h, 0) >= 0 {
		return false
	}
	if !utf8.Valid(h) && !utf8.Valid(h[:len(h)-min(len(h), utf8.UTFMax-1)]) {
		return false
	}
	lead := bytes.ToLower(bytes.TrimSpace(h[:min(len(h), 512)]))
	for _, tag := range []string{"<!doctype html", "<html", "<script", "<svg", "<iframe", "<body"} {
		if bytes.HasPrefix(lead, []byte(tag)) {
			return false
		}
	}
	return true
}

// ErrContent means the bytes are not what the declared type says.
var ErrContent = errors.New("file content does not match its type")

// CheckContent compares the first bytes of a file with its declared content type.
func CheckContent(contentType string, head []byte) error {
	t, ok := Types[contentType]
	if !ok {
		return fmt.Errorf("content type %q is not accepted", contentType)
	}
	if len(head) == 0 {
		return fmt.Errorf("%w: the file is empty", ErrContent)
	}
	if !t.check(head) {
		return fmt.Errorf("%w (declared %s)", ErrContent, contentType)
	}
	return nil
}
