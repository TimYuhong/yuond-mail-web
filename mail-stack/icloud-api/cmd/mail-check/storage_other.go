//go:build !linux

package main

func availableBytes(string) *uint64 { return nil }
