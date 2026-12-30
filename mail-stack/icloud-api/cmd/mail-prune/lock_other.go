//go:build !linux

package main

import (
	"errors"
	"os"
)

func acquire(string) (*os.File, error) { return nil, errors.New("mail-prune requires a Linux flock") }
