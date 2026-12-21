package webhooks

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAuthCheck(t *testing.T) {
	ok := []Auth{
		{Type: AuthBearer, Token: "tok"},
		{Type: AuthBasic, Username: "AC123", Password: "pw"},
		{Type: AuthHeader, Name: "Authorization", Prefix: "GenieKey", Value: "k"},
		{Type: AuthHeader, Name: "X-Api-Key", Value: "k"},
		{Type: AuthSecret, Value: "R0UT1NG"},
	}
	for _, a := range ok {
		if err := a.Check(); err != nil {
			t.Errorf("%+v: %v", a, err)
		}
	}
	bad := []Auth{
		{Type: "oauth"},
		{Type: AuthBearer},
		{Type: AuthBearer, Token: "a\r\nX-Injected: 1"},
		{Type: AuthBasic, Username: "u"},
		{Type: AuthBasic, Username: "u:x", Password: "p"},
		{Type: AuthHeader, Value: "k"},
		{Type: AuthHeader, Name: "Bad Header", Value: "k"},
		{Type: AuthHeader, Name: "webhook-signature", Value: "k"},
		{Type: AuthHeader, Name: "Content-Type", Value: "k"},
		{Type: AuthHeader, Name: "Authorization", Prefix: "Two words", Value: "k"},
		{Type: AuthSecret},
	}
	for _, a := range bad {
		if err := a.Check(); err == nil {
			t.Errorf("accepted %+v", a)
		}
	}
	// Only the fields of the type are kept.
	a := Auth{Type: AuthBearer, Token: "t", Password: "stray", Name: " X "}
	_ = a.Check()
	if a != (Auth{Type: AuthBearer, Token: "t"}) {
		t.Errorf("%+v", a)
	}
}

func TestAuthHeadersAndView(t *testing.T) {
	cases := []struct {
		a      Auth
		header string
		value  string
		last4  string
	}{
		{Auth{Type: AuthBearer, Token: "tok_0123456789abcd"}, "Authorization", "Bearer tok_0123456789abcd", "abcd"},
		{Auth{Type: AuthBasic, Username: "Aladdin", Password: "open sesame"}, "Authorization", "Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==", ""},
		{Auth{Type: AuthHeader, Name: "Authorization", Prefix: "GenieKey", Value: "eb243592-faa2-4ba2-a551q-1afdf565c889"}, "Authorization", "GenieKey eb243592-faa2-4ba2-a551q-1afdf565c889", "c889"},
		{Auth{Type: AuthHeader, Name: "X-Api-Key", Value: "short"}, "X-Api-Key", "short", ""},
		{Auth{Type: AuthSecret, Value: "R0UTINGKEY0123456789"}, "", "", "6789"},
	}
	for _, c := range cases {
		h := c.a.Headers()
		if c.header == "" {
			if len(h) != 0 {
				t.Errorf("%s: headers %v", c.a.Type, h)
			}
		} else if h[c.header] != c.value || len(h) != 1 {
			t.Errorf("%s: headers %v", c.a.Type, h)
		}
		v := c.a.View()
		got := ""
		if v.Last4 != nil {
			got = *v.Last4
		}
		if got != c.last4 || v.Type != c.a.Type {
			t.Errorf("%s: view %+v", c.a.Type, v)
		}
		// The view never holds the secret.
		b, _ := json.Marshal(v)
		if s := c.a.Secret(); strings.Contains(string(b), s) {
			t.Errorf("%s: view %s shows the secret", c.a.Type, b)
		}
	}
	var none *Auth
	if none.Headers() != nil || none.Secret() != "" || none.Scrub("x") != "x" || MaskedSecret(none) != "" {
		t.Error("nil auth")
	}
}

func TestAuthMaskAndScrub(t *testing.T) {
	a := &Auth{Type: AuthBasic, Username: "ACxxxxxxxxxxxxxxxx1234", Password: "auth-token-0123456789"}
	v := a.View()
	if *v.UsernameLast4 != "1234" || *v.Last4 != "6789" {
		t.Errorf("%+v", v)
	}
	if h := MaskedHeaders(&v); h["Authorization"] != "Basic ••••6789" {
		t.Error(h)
	}
	if MaskedSecret(a) != "••••6789" || MaskedSecret(&Auth{Type: AuthSecret, Value: "short"}) != Mask {
		t.Error("masked secret")
	}
	echo := `HTTP 401 Unauthorized: {"error":"bad token auth-token-0123456789","header":"Basic ` + a.Headers()["Authorization"][6:] + `"}`
	got := a.Scrub(echo)
	if strings.Contains(got, "auth-token-0123456789") || strings.Contains(got, a.Headers()["Authorization"][6:]) || !strings.Contains(got, Mask) {
		t.Error(got)
	}
	if MaskedHeaders(&AuthView{Type: AuthSecret}) != nil {
		t.Error("a body secret has no header")
	}
}

func TestAuthSealRoundTrip(t *testing.T) {
	ConfigureAuth("a-token-secret-a-token-secret-123456")
	a := &Auth{Type: AuthHeader, Name: "Authorization", Prefix: "GenieKey", Value: "very-secret-api-key-9999"}
	sealed, view, err := a.Seal()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(sealed, "enc:v1:") || strings.Contains(sealed, a.Value) || strings.Contains(string(view), a.Value) {
		t.Fatalf("sealed %s view %s", sealed, view)
	}
	got, err := OpenAuth(&sealed)
	if err != nil || *got != *a {
		t.Fatalf("%+v %v", got, err)
	}
	if got, err := OpenAuth(nil); got != nil || err != nil {
		t.Error("nil sealed")
	}
	ConfigureAuth("another-token-secret-another-secret!")
	if _, err := OpenAuth(&sealed); err == nil || !strings.Contains(err.Error(), "enter them again") {
		t.Errorf("opened with the wrong key: %v", err)
	}
}

func TestReadAuthChange(t *testing.T) {
	c, err := ReadAuthChange(map[string]any{}, "https://x")
	if err != nil || c.Set {
		t.Error("absent")
	}
	c, err = ReadAuthChange(map[string]any{"auth": nil}, "https://x")
	if err != nil || !c.Set || c.Auth != nil {
		t.Error("null")
	}
	c, err = ReadAuthChange(map[string]any{"auth": map[string]any{"type": "bearer", "token": "t"}}, "https://x")
	if err != nil || c.Auth == nil || c.Auth.Token != "t" {
		t.Error("object", err)
	}
	if _, err := ReadAuthChange(map[string]any{"auth": map[string]any{"type": "bearer", "token": "t"}}, "mailto:a@example.com"); err == nil {
		t.Error("email took credentials")
	}
}
