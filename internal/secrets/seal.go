package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strings"
)

// Credentials Fieldline must use later (storage passwords, the SMTP password) are kept encrypted, not hashed.

const sealedPrefix = "enc:v1:"

// DeriveKey makes a purpose-specific 32-byte key from the server's token secret.
func DeriveKey(tokenSecret, purpose string) []byte {
	h := hmac.New(sha256.New, []byte(tokenSecret))
	h.Write([]byte(purpose))
	return h.Sum(nil)
}

// Seal encrypts a credential with AES-256-GCM; the result is "enc:v1:" + base64url(nonce || ciphertext).
func Seal(key []byte, plain string) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return sealedPrefix + base64.RawURLEncoding.EncodeToString(gcm.Seal(nonce, nonce, []byte(plain), nil)), nil
}

// Unseal reverses Seal. A value without the prefix is returned as is (never written, but tolerated).
func Unseal(key []byte, s string) (string, error) {
	if !strings.HasPrefix(s, sealedPrefix) {
		return s, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(s, sealedPrefix))
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(raw) < gcm.NonceSize() {
		return "", errors.New("short ciphertext")
	}
	out, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
	if err != nil {
		return "", errors.New("stored credentials cannot be decrypted (the server's token secret changed); enter them again")
	}
	return string(out), nil
}
