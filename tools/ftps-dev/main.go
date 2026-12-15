// Command ftps-dev runs a local FTPS server (explicit TLS, self-signed certificate) for trying Fieldline's FTP file
// storage by hand. Files land in ./data/ftps. Not for production.
//
//	go run ./tools/ftps-dev
//
// Then in Operations → File storage choose FTP: host 127.0.0.1, port 57060, the user and password it prints,
// TLS "explicit", and tick "skip certificate check" (the certificate is self-signed).
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net"
	"os"
	"time"

	"goftp.io/server/v2"
	"goftp.io/server/v2/driver/file"
)

func main() {
	root := flag.String("root", "data/ftps", "folder to serve")
	port := flag.Int("port", 57060, "control port")
	passive := flag.String("passive", "57061-57069", "passive data ports")
	user := flag.String("user", "fieldline", "user name")
	pass := flag.String("password", "fieldline-dev", "password")
	flag.Parse()

	if err := os.MkdirAll(*root, 0o755); err != nil {
		log.Fatal(err)
	}
	drv, err := file.NewDriver(*root)
	if err != nil {
		log.Fatal(err)
	}
	s, err := server.NewServer(&server.Options{
		Driver:       drv,
		Auth:         &server.SimpleAuth{Name: *user, Password: *pass},
		Perm:         server.NewSimplePerm("fieldline", "fieldline"),
		Hostname:     "127.0.0.1",
		PublicIP:     "127.0.0.1",
		Port:         *port,
		PassivePorts: *passive,
		TLS:          true,
		ExplicitFTPS: true,
		ForceTLS:     true,
		TLSConfig:    selfSigned(),
	})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("FTPS (explicit TLS) on 127.0.0.1:%d, passive %s, user %q, password %q, files in %s\n", *port, *passive, *user, *pass, *root)
	log.Fatal(s.ListenAndServe())
}

func selfSigned() *tls.Config {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		log.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(365 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		log.Fatal(err)
	}
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12}
}
