package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestReadCredentials(t *testing.T) {
	c, err := readCredentials(context.Background(), strings.NewReader("{\n\"secret\":\"abc\"\n}"), time.Second)
	if err != nil || c.Secret != "abc" {
		t.Fatalf("credentials=%+v err=%v", c, err)
	}
	for _, input := range []string{"bad", strings.Repeat("x", 1024*1024+1)} {
		if _, err := readCredentials(context.Background(), strings.NewReader(input), time.Second); err == nil {
			t.Fatal("invalid or oversized credentials accepted")
		}
	}
	r, w := io.Pipe()
	defer r.Close()
	defer w.Close()
	if _, err := readCredentials(context.Background(), r, 20*time.Millisecond); err == nil {
		t.Fatal("blocked credential read did not time out")
	}
}

// The subprocess never receives complete credentials and therefore cannot start
// a real tsnet node. Exercise the actual signal and fd-7 paths while stdin is
// kept open, including a partial JSON document.
func TestBlockedCredentialsProcessExit(t *testing.T) {
	if os.Getenv("DSH_BLOCKED_STDIN_HELPER") == "1" {
		if err := run(options{target: "http://127.0.0.1:1", dir: os.Getenv("DSH_TEST_DIR")}); err != nil {
			t.Fatal(err)
		}
		return
	}
	if runtime.GOOS == "windows" {
		t.Skip("fd 7 control and Unix signals")
	}
	for _, cause := range []string{"control", "signal"} {
		t.Run(cause, func(t *testing.T) {
			controlRead, controlWrite, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer controlRead.Close()
			defer controlWrite.Close()
			cmd := exec.Command(os.Args[0], "-test.run=^TestBlockedCredentialsProcessExit$")
			cmd.Env = append(os.Environ(), "DSH_BLOCKED_STDIN_HELPER=1", "DSH_SUBPROCESS_CONTROL=pipe", "DSH_TEST_DIR="+t.TempDir())
			// ExtraFiles maps indices 0..4 to fds 3..7.
			cmd.ExtraFiles = []*os.File{controlRead, controlRead, controlRead, controlRead, controlRead}
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cmd.Process.Kill(); _ = stdin.Close() }()
			_ = controlRead.Close()
			if _, err := io.WriteString(stdin, `{"secret":`); err != nil {
				t.Fatal(err)
			}
			// Allow the child to register handlers and enter the blocked read.
			time.Sleep(200 * time.Millisecond)
			if cause == "control" {
				_ = controlWrite.Close()
			} else if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- cmd.Wait() }()
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("child failed: %v", err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("child remained blocked on stdin")
			}
		})
	}
}

func TestRunNodeStartupFailuresCleanUp(t *testing.T) {
	want := errors.New("failed")
	for _, stage := range []string{"up", "listen"} {
		t.Run(stage, func(t *testing.T) {
			closed := false
			var events []event
			err := runNode(context.Background(), func() error { closed = true; return nil },
				func() (event, error) {
					if stage == "up" {
						return event{}, want
					}
					return event{Type: "ready"}, nil
				}, func() (net.Listener, error) { return nil, want },
				func(event) http.Handler { t.Fatal("handler called"); return nil },
				func(e event) { events = append(events, e) }, time.Second)
			if !errors.Is(err, want) || !closed {
				t.Fatalf("err=%v closed=%v", err, closed)
			}
			if len(events) != 1 || events[0].State != "starting" {
				t.Fatalf("events=%+v", events)
			}
		})
	}
}

func TestRunNodeCancellationDuringStartup(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	closed := false
	err := runNode(ctx, func() error { closed = true; return nil },
		func() (event, error) { cancel(); return event{}, context.Canceled },
		func() (net.Listener, error) { t.Fatal("listen called"); return nil, nil },
		func(event) http.Handler { t.Fatal("handler called"); return nil },
		func(event) {}, time.Second)
	if err != nil || !closed {
		t.Fatalf("err=%v closed=%v", err, closed)
	}
}

type failingListener struct{ closed bool }

func (*failingListener) Accept() (net.Conn, error) { return nil, errors.New("accept failed") }
func (l *failingListener) Close() error            { l.closed = true; return nil }
func (*failingListener) Addr() net.Addr            { return &net.TCPAddr{} }

func TestRunNodeServeFailureCleansUp(t *testing.T) {
	ln := &failingListener{}
	closed := false
	var events []event
	err := runNode(context.Background(), func() error { closed = true; return nil },
		func() (event, error) { return event{Type: "ready"}, nil },
		func() (net.Listener, error) { return ln, nil },
		func(event) http.Handler { return http.NotFoundHandler() },
		func(e event) { events = append(events, e) }, time.Second)
	if err == nil || !closed || !ln.closed {
		t.Fatalf("err=%v node=%v listener=%v", err, closed, ln.closed)
	}
	if len(events) != 2 || events[1].Type != "ready" {
		t.Fatalf("events=%+v", events)
	}
}

func TestRunNodeCancellationBoundsShutdown(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready := make(chan struct{})
	entered := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })
	closed := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- runNode(ctx, func() error { close(closed); return nil },
			func() (event, error) { return event{Type: "ready"}, nil },
			func() (net.Listener, error) { return ln, nil },
			func(event) http.Handler {
				return http.HandlerFunc(func(http.ResponseWriter, *http.Request) { close(entered); <-release })
			},
			func(e event) {
				if e.Type == "ready" {
					close(ready)
				}
			}, 50*time.Millisecond)
	}()
	<-ready
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("handler did not start")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not finish")
	}
	select {
	case <-closed:
	default:
		t.Fatal("node not closed")
	}
}
