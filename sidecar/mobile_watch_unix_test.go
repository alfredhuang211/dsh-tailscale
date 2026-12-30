//go:build !windows

package main

import (
	"io"
	"net"
	"net/netip"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
)

type testMobileWatcher struct{ events chan ipn.Notify }

func (w *testMobileWatcher) Next() (ipn.Notify, error) {
	n, ok := <-w.events
	if !ok {
		return ipn.Notify{}, io.EOF
	}
	return n, nil
}
func (w *testMobileWatcher) Close() error { return nil }

func TestMobileWatcherLossClosesListener(t *testing.T) {
	ip := netip.MustParseAddr("100.80.90.100")
	listener := &testListener{make(chan net.Conn), make(chan struct{})}
	m := &mobileManager{ip4: func() netip.Addr { return ip }, listen: func(string, string) (net.Listener, error) { return listener, nil }}
	w := &testMobileWatcher{make(chan ipn.Notify)}
	done := make(chan struct{})
	go func() { watchMobileIdentity(w, m); close(done) }()
	state := ipn.Running
	w.events <- ipn.Notify{State: &state, InitialStatus: &ipnstate.Status{TailscaleIPs: []netip.Addr{ip}}}
	// Synchronize behind setIdentity rather than assuming the watch goroutine ran.
	deadline := time.Now().Add(time.Second)
	for {
		m.mu.Lock()
		ready := m.validated == ip
		m.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("identity not observed")
		}
		time.Sleep(time.Millisecond)
	}
	if err := m.start(1, ip.String(), 444, filepath.Join(t.TempDir(), "gateway.sock"), strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	close(w.events)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("watcher did not stop")
	}
	select {
	case <-listener.done:
	default:
		t.Fatal("listener survived watch loss")
	}
}
