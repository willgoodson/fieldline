package webhooks

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDeliveryFailuresAreDescribedInWords(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html")
		w.WriteHeader(502)
		_, _ = w.Write([]byte("<html><body><h1>Bad gateway</h1>\n<p>upstream down</p></body></html>"))
	}))
	defer srv.Close()
	res := PostSigned(t.Context(), srv.URL, prefix+"dGVzdA==", "msg_1", "{}", "application/json", 2*time.Second)
	if res.Status == nil || *res.Status != 502 || res.Error == nil || *res.Error != "HTTP 502 Bad Gateway: Bad gateway upstream down" {
		t.Fatalf("502: got %v %v", res.Status, res.Error)
	}

	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	res = PostSigned(t.Context(), "http://"+addr+"/x", prefix+"dGVzdA==", "msg_2", "{}", "application/json", 2*time.Second)
	if res.Status != nil || res.Error == nil || *res.Error != "Connection refused by "+addr+": nothing is listening on that port" {
		t.Fatalf("refused: got %v", *res.Error)
	}

	res = PostSigned(t.Context(), "http://no-such-host.invalid/x", prefix+"dGVzdA==", "msg_3", "{}", "application/json", 2*time.Second)
	if res.Error == nil || !strings.HasPrefix(*res.Error, "DNS lookup failed") {
		t.Fatalf("dns: got %v", *res.Error)
	}

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer tlsSrv.Close()
	res = PostSigned(t.Context(), tlsSrv.URL, prefix+"dGVzdA==", "msg_4", "{}", "application/json", 2*time.Second)
	if res.Error == nil || !strings.HasPrefix(*res.Error, "TLS error:") {
		t.Fatalf("tls: got %v", *res.Error)
	}
}
