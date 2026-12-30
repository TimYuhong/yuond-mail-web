//go:build !linux

package inbox

import (
	"errors"
	"os"
)

func claimState(path string) (*os.File, error) {
	return nil, errors.New("viewer writer ownership requires Linux file locking")
}
