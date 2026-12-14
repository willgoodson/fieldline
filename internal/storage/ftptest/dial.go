package ftptest

import (
	"net"
	"strconv"
	"time"
)

func dial(port int) (net.Conn, error) {
	return net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 200*time.Millisecond)
}

func sleep() { time.Sleep(50 * time.Millisecond) }
