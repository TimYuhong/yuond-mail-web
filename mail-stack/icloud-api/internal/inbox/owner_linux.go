package inbox

import (
	"fmt"
	"os"
	"syscall"
)

func claimState(path string) (*os.File, error) {
	f, err := os.OpenFile(path+".writer.lock", os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("viewer state already owned: %w", err)
	}
	return f, nil
}
