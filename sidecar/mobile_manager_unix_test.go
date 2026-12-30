//go:build !windows

package main

import (
	"net"
	"net/netip"
	"path/filepath"
	"strings"
	"testing"
)

func TestMobileManagerLifecycleAndConflicts(t *testing.T) {
	ip := netip.MustParseAddr("100.80.90.100")
	count := 0
	m := &mobileManager{ip4: func() netip.Addr { return ip }, listen: func(network, address string) (net.Listener, error) {
		count++
		if network != "tcp" || address != "100.80.90.100:444" {
			t.Fatalf("unexpected listen %s %s", network, address)
		}
		return &testListener{make(chan net.Conn), make(chan struct{})}, nil
	}}
	m.setIdentity(ip)
	path := filepath.Join(t.TempDir(), "gateway.sock")
	token := strings.Repeat("a", 64)
	if err := m.start(1, ip.String(), 444, path, token); err != nil {
		t.Fatal(err)
	}
	if err := m.start(2, ip.String(), 444, path, token); err == nil {
		t.Fatal("second bridge admitted")
	}
	m.stop()
	m.stop()
	if err := m.start(3, "100.80.90.101", 444, path, token); err == nil {
		t.Fatal("stale address admitted")
	}
	if err := m.start(4, ip.String(), 444, path, "bad"); err == nil {
		t.Fatal("invalid capability admitted")
	}
	if count != 1 {
		t.Fatalf("unexpected listener count %d", count)
	}
}

func TestMobileManagerChecksAddressAfterBinding(t *testing.T) {
	ip := netip.MustParseAddr("100.80.90.100")
	listener := &testListener{make(chan net.Conn), make(chan struct{})}
	m := &mobileManager{ip4: func() netip.Addr { return ip }, listen: func(string, string) (net.Listener, error) {
		ip = netip.MustParseAddr("100.80.90.101")
		return listener, nil
	}}
	m.setIdentity(ip)
	err := m.start(1, "100.80.90.100", 444, filepath.Join(t.TempDir(), "gateway.sock"), strings.Repeat("a", 64))
	if err == nil {
		t.Fatal("changed address admitted")
	}
	select {
	case <-listener.done:
	default:
		t.Fatal("listener left open")
	}
}

func TestMobileManagerIdentityChangeStopsListener(t *testing.T) {
	ip := netip.MustParseAddr("100.80.90.100")
	listener := &testListener{make(chan net.Conn), make(chan struct{})}
	failed := make(chan struct{}, 1)
	m := &mobileManager{ip4: func() netip.Addr { return ip }, listen: func(string, string) (net.Listener, error) { return listener, nil }, onFailure: func(uint64) { failed <- struct{}{} }}
	m.setIdentity(ip)
	if err := m.start(1, ip.String(), 444, filepath.Join(t.TempDir(), "gateway.sock"), strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	m.setIdentity(netip.MustParseAddr("100.80.90.101"))
	select {
	case <-listener.done:
	default:
		t.Fatal("old listener survived identity change")
	}
	select {
	case <-failed:
	default:
		t.Fatal("missing failure notification")
	}
	if err := m.start(2, ip.String(), 444, filepath.Join(t.TempDir(), "gateway.sock"), strings.Repeat("a", 64)); err == nil {
		t.Fatal("old identity admitted")
	}
}

func TestMobileManagerDelayedFailureRetainsOldBridgeID(t *testing.T) {
	ip := netip.MustParseAddr("100.80.90.100")
	entered := make(chan uint64, 1)
	release := make(chan struct{})
	done := make(chan struct{})
	listeners := make([]*testListener, 0, 2)
	m := &mobileManager{
		ip4: func() netip.Addr { return ip },
		listen: func(string, string) (net.Listener, error) {
			l := &testListener{make(chan net.Conn), make(chan struct{})}
			listeners = append(listeners, l)
			return l, nil
		},
		onFailure: func(id uint64) { entered <- id; <-release },
	}
	m.setIdentity(ip)
	path, token := filepath.Join(t.TempDir(), "gateway.sock"), strings.Repeat("a", 64)
	if err := m.start(1, ip.String(), 444, path, token); err != nil {
		t.Fatal(err)
	}
	go func() { m.setIdentity(netip.Addr{}); close(done) }()
	if id := <-entered; id != 1 {
		t.Fatalf("failure ID = %d", id)
	}
	m.setIdentity(ip)
	if err := m.start(3, ip.String(), 444, path, token); err != nil {
		t.Fatal(err)
	}
	close(release)
	<-done
	select {
	case <-listeners[1].done:
		t.Fatal("replacement listener closed by old failure")
	default:
	}
	m.stop()
}
