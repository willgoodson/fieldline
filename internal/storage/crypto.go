package storage

import "github.com/willgoodson/fieldline/internal/secrets"

// Storage credentials are sealed like every stored credential (internal/secrets).
func deriveKey(tokenSecret, purpose string) []byte  { return secrets.DeriveKey(tokenSecret, purpose) }
func seal(key []byte, plain string) (string, error) { return secrets.Seal(key, plain) }
func unseal(key []byte, s string) (string, error)   { return secrets.Unseal(key, s) }
