package storage

// NewLocalForTest and NewFTPForTest build a back-end directly, for tests outside this package.
func NewLocalForTest(dir string) (Backend, error) { return newLocal(LocalConfig{Dir: dir}) }

// NewFTPForTest builds an FTP back-end directly.
func NewFTPForTest(c FTPConfig) (Backend, error) { return newFTP(c) }
