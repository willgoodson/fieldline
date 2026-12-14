// Package ftptest runs a small FTP server on disk for tests. Ports must stay in the local test range.
package ftptest

import (
	"fmt"

	"goftp.io/server/v2"
	"goftp.io/server/v2/driver/file"
)

// Start serves root over FTP on 127.0.0.1:port, with passive data ports passive ("57346-57349"), and returns when
// the server is listening in the background. Close it with Shutdown.
func Start(root string, port int, passive, user, password string) (*server.Server, error) {
	drv, err := file.NewDriver(root)
	if err != nil {
		return nil, err
	}
	s, err := server.NewServer(&server.Options{
		Driver:       drv,
		Auth:         &server.SimpleAuth{Name: user, Password: password},
		Perm:         server.NewSimplePerm("test", "test"),
		Hostname:     "127.0.0.1",
		PublicIP:     "127.0.0.1",
		Port:         port,
		PassivePorts: passive,
		Logger:       quiet{},
	})
	if err != nil {
		return nil, err
	}
	errc := make(chan error, 1)
	go func() { errc <- s.ListenAndServe() }()
	// Wait until it accepts connections (or failed to start).
	for i := 0; i < 100; i++ {
		select {
		case err := <-errc:
			return nil, fmt.Errorf("ftp test server: %w", err)
		default:
		}
		if c, err := dial(port); err == nil {
			_ = c.Close()
			return s, nil
		}
		sleep()
	}
	return nil, fmt.Errorf("ftp test server did not start on port %d", port)
}

// quiet drops the server's per-command logging.
type quiet struct{}

func (quiet) Print(string, interface{})             {}
func (quiet) Printf(string, string, ...interface{}) {}
func (quiet) PrintCommand(string, string, string)   {}
func (quiet) PrintResponse(string, int, string)     {}
