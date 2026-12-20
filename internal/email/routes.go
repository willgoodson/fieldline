package email

import (
	"net/http"
	"net/mail"
	"strings"
	"time"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/netguard"
)

type settingsView struct {
	Configured  bool    `json:"configured"`
	Host        string  `json:"host"`
	Port        int     `json:"port"`
	TLS         string  `json:"tls"`
	Username    *string `json:"username"`
	PasswordSet bool    `json:"passwordSet"`
	From        string  `json:"from"`
	FromName    *string `json:"fromName"`
	UpdatedAt   *string `json:"updatedAt"`
	UpdatedBy   *string `json:"updatedBy"`
}

func viewOf(s *Settings) settingsView {
	if s == nil {
		return settingsView{Port: 587, TLS: "starttls"}
	}
	at := httpx.ISOTime(s.UpdatedAt)
	return settingsView{Configured: true, Host: s.Host, Port: s.Port, TLS: s.TLS, Username: s.Username, PasswordSet: s.HasPassword,
		From: s.From, FromName: s.FromName, UpdatedAt: &at, UpdatedBy: s.UpdatedBy}
}

func emptyToNil(s *string) *string {
	if s == nil || strings.TrimSpace(*s) == "" {
		return nil
	}
	t := strings.TrimSpace(*s)
	return &t
}

// Register mounts /email/settings and /email/test, and sets the key the password is sealed with.
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	Configure(a.Config.TokenSecret)
	const config = "admin:config"

	load := func(r *http.Request) (*Settings, error) {
		s, err := Load(r.Context(), pool)
		if err == ErrNotConfigured {
			return nil, nil
		}
		return s, err
	}

	rt.Get("/email/settings", func(w http.ResponseWriter, r *http.Request) error {
		s, err := load(r)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, viewOf(s))
	}, config)

	rt.Put("/email/settings", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			Host     string  `json:"host"`
			Port     int     `json:"port"`
			TLS      string  `json:"tls"`
			Username *string `json:"username"`
			Password *string `json:"password"`
			From     string  `json:"from"`
			FromName *string `json:"fromName"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		from, err := mail.ParseAddress(strings.TrimSpace(in.From))
		if err != nil {
			return httpx.BadRequest("invalid_address", "from must be an email address, like fieldline@example.com")
		}
		host := strings.TrimSpace(in.Host)
		if host == "" || strings.ContainsAny(host, " /:") {
			return httpx.BadRequest("invalid_host", "host must be a server name, like smtp.example.com")
		}
		if err := netguard.CheckLiteral(host); err != nil {
			return httpx.Unprocessable("blocked_host", err.Error())
		}
		// password: absent keeps the stored one, null or "" removes it, a value replaces it.
		_, hasPassword := httpx.BodyMap(r)["password"]
		var sealed *string
		if in.Password != nil && *in.Password != "" {
			v, err := SealPassword(*in.Password)
			if err != nil {
				return err
			}
			sealed = &v
		}
		username := emptyToNil(in.Username)
		if username == nil {
			hasPassword, sealed = true, nil // no user, no password
		}
		if _, err := pool.Exec(r.Context(),
			`INSERT INTO email_settings (id, host, port, tls, username, password, from_address, from_name, updated_at, updated_by)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, now(), $8)
       ON CONFLICT (id) DO UPDATE SET host = $1, port = $2, tls = $3, username = $4,
         password = CASE WHEN $9 THEN $5 ELSE email_settings.password END,
         from_address = $6, from_name = $7, updated_at = now(), updated_by = $8`,
			host, in.Port, in.TLS, username, sealed, from.Address, emptyToNil(in.FromName), httpx.PrincipalOf(r).Name, hasPassword); err != nil {
			return err
		}
		s, err := load(r)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, viewOf(s))
	}, config)

	rt.Delete("/email/settings", func(w http.ResponseWriter, r *http.Request) error {
		if _, err := pool.Exec(r.Context(), "DELETE FROM email_settings"); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, config)

	rt.Post("/email/test", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			To string `json:"to"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		to, err := mail.ParseAddress(strings.TrimSpace(in.To))
		if err != nil {
			return httpx.BadRequest("invalid_address", "to must be an email address")
		}
		s, err := Load(r.Context(), pool)
		if err == ErrNotConfigured {
			return httpx.Conflict("email_not_configured", err.Error())
		}
		if err != nil {
			return err
		}
		started := time.Now()
		sendErr := Send(r.Context(), s, Message{To: []string{to.Address}, Subject: "Fieldline test email",
			Text: "This is a test email from Fieldline. Email from workflows and subscriptions will arrive like this.\n\nSent by " + httpx.PrincipalOf(r).Name + "."}, 15*time.Second)
		out := map[string]any{"ok": sendErr == nil, "latencyMs": time.Since(started).Milliseconds()}
		if sendErr != nil {
			out["error"] = sendErr.Error()
		}
		return httpx.JSON(w, http.StatusOK, out)
	}, config)
}
