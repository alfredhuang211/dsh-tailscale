//go:build !windows

package main

import (
	"io"
	"os"
	"sync"
)

// The managed parent retains the write end for its entire lifetime. This is
// deliberately opt-in: fd 7 may belong to an unrelated standalone caller.
func watchParentControl(cancel func()) func() {
	if os.Getenv("DSH_SUBPROCESS_CONTROL") != "pipe" {
		return func() {}
	}
	f := os.NewFile(7, "parent-control")
	if f == nil {
		cancel()
		return func() {}
	}
	return watchControl(f, cancel)
}

// Serialize cancellation with explicit shutdown so closing our own reader does
// not report the resulting read error as a parent failure.
func watchControl(r io.ReadCloser, cancel func()) func() {
	var mu sync.Mutex
	stopped := false
	go cancelOnEOF(r, func() {
		mu.Lock()
		defer mu.Unlock()
		if !stopped {
			cancel()
		}
	})
	return func() {
		mu.Lock()
		stopped = true
		mu.Unlock()
		_ = r.Close()
	}
}

func cancelOnEOF(r io.Reader, cancel func()) {
	_, _ = io.Copy(io.Discard, r)
	cancel()
}
