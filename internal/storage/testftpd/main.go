// Command testftpd is a throwaway FTP server for the API test suite: testftpd ROOT PORT PASSIVE USER PASSWORD.
// It only serves ports in the local test range 57345-57349.
package main

import (
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"github.com/willgoodson/fieldline/internal/storage/ftptest"
)

func main() {
	if len(os.Args) != 6 {
		fmt.Fprintln(os.Stderr, "usage: testftpd ROOT PORT PASSIVE_PORTS USER PASSWORD")
		os.Exit(2)
	}
	port, err := strconv.Atoi(os.Args[2])
	if err != nil || port < 57345 || port > 57349 {
		fmt.Fprintln(os.Stderr, "PORT must be within 57345-57349")
		os.Exit(2)
	}
	s, err := ftptest.Start(os.Args[1], port, os.Args[3], os.Args[4], os.Args[5])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("ready")
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	<-sig
	_ = s.Shutdown()
}
