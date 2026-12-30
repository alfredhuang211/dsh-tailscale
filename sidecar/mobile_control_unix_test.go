//go:build !windows

package main

import (
	"bufio"
	"encoding/json"
	"net"
	"net/netip"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMobileControlStopsOnEOF(t *testing.T) {
	parent, child := net.Pipe()
	listener := &testListener{make(chan net.Conn), make(chan struct{})}
	m := &mobileManager{ip4: func() netip.Addr { return netip.MustParseAddr("100.80.90.100") }, listen: func(string, string) (net.Listener, error) { return listener, nil }}
	m.setIdentity(netip.MustParseAddr("100.80.90.100"))
	control := &mobileControl{stream: child, manager: m}
	done := make(chan struct{})
	go func() { control.run(); close(done) }()
	err := json.NewEncoder(parent).Encode(mobileCommand{ID: 1, Op: "start", ExpectedTailnetIP4: "100.80.90.100", Port: 444, SocketPath: filepath.Join(t.TempDir(), "gateway.sock"), Token: strings.Repeat("a", 64)})
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		ID uint64
		OK bool
	}
	if err := json.NewDecoder(bufio.NewReader(parent)).Decode(&reply); err != nil || !reply.OK || reply.ID != 1 {
		t.Fatalf("reply=%+v err=%v", reply, err)
	}
	_ = parent.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("control did not stop")
	}
	select {
	case <-listener.done:
	default:
		t.Fatal("listener left open on EOF")
	}
	_ = child.Close()
}
