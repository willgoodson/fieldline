-- Email delivery: one row of SMTP settings, edited in /ops/. Subscriptions and action targets whose URL is a
-- mailto: address are delivered as email through it. The password is encrypted ("enc:v1:...") with a key derived
-- from the server's token secret, like the file storage credentials.
CREATE TABLE email_settings (
  id           smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  host         text NOT NULL,
  port         integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  tls          text NOT NULL CHECK (tls IN ('none', 'starttls', 'tls')),
  username     text,
  password     text,
  from_address text NOT NULL,
  from_name    text,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   text
);
