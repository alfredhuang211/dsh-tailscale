//go:build !windows

package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"
)

func TestControlPipeEOF(t *testing.T) {
	r, w := io.Pipe()
	defer r.Close()
	done := make(chan struct{})
	go cancelOnEOF(r, func() { close(done) })
	if _, err := w.Write([]byte("keepalive")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
		t.Fatal("cancelled before EOF")
	default:
	}
	_ = w.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("EOF did not cancel")
	}
}

func TestControlPipeReadErrorCancels(t *testing.T) {
	r, w := io.Pipe()
	called := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() { cancelOnEOF(r, func() { called <- struct{}{} }); close(done) }()
	_ = w.CloseWithError(errors.New("read failed"))
	<-done
	select {
	case <-called:
	default:
		t.Fatal("read error did not cancel")
	}
}

func TestControlPipeExplicitCloseDoesNotCancel(t *testing.T) {
	r, w := io.Pipe()
	defer w.Close()
	called := make(chan struct{}, 1)
	stop := watchControl(r, func() { called <- struct{}{} })
	stop()
	select {
	case <-called:
		t.Fatal("explicit close cancelled control")
	case <-time.After(100 * time.Millisecond):
	}
}

func TestControlPipeMissingFDInProcess(t *testing.T) {
	if os.Getenv("DSH_CONTROL_MISSING_FD_HELPER") == "1" {
		_ = syscall.Close(7)
		done := make(chan struct{})
		stop := watchParentControl(func() { close(done) })
		defer stop()
		select {
		case <-done:
			return
		case <-time.After(time.Second):
			t.Fatal("missing control fd did not cancel")
		}
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestControlPipeMissingFDInProcess$")
	cmd.Env = append(os.Environ(), "DSH_CONTROL_MISSING_FD_HELPER=1", "DSH_SUBPROCESS_CONTROL=pipe")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("helper failed: %v\n%s", err, out)
	}
}
