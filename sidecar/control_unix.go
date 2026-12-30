//go:build !windows

package main

import (
	"context"
	"io"
	"net"
	"net/netip"
	"os"
	"strconv"
	"sync"

	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

type nodeControl struct {
	ctx     context.Context
	file    *os.File
	manager *mobileManager
	control *mobileControl
	cancel  func()
}

func newNodeControl(ctx context.Context, cancel func()) *nodeControl {
	n := &nodeControl{ctx: ctx, cancel: cancel}
	if os.Getenv("DSH_SUBPROCESS_CONTROL") != "pipe" {
		return n
	}
	n.file = os.NewFile(7, "parent-control")
	if n.file == nil {
		cancel()
		return n
	}
	n.manager = &mobileManager{
		listen: func(string, string) (net.Listener, error) { return nil, net.ErrClosed },
		ip4:    func() netip.Addr { return netip.Addr{} },
	}
	n.control = &mobileControl{stream: n.file, manager: n.manager}
	n.manager.onFailure = func(id uint64) { _ = n.control.notifyFailure(id) }
	go func() { n.control.run(); cancel() }()
	return n
}

func (n *nodeControl) ready(srv *tsnet.Server, existingListen string) {
	if n.manager == nil {
		return
	}
	lc, err := srv.LocalClient()
	if err != nil {
		return
	}
	w, err := lc.WatchIPNBus(n.ctx, ipn.NotifyInitialState|ipn.NotifyInitialStatus)
	if err != nil {
		return
	}
	n.manager.mu.Lock()
	_, port, err := net.SplitHostPort(existingListen)
	if err != nil {
		n.manager.mu.Unlock()
		_ = w.Close()
		return
	}
	n.manager.reservedPort, err = strconv.Atoi(port)
	if err != nil || n.manager.reservedPort < 1 {
		n.manager.mu.Unlock()
		_ = w.Close()
		return
	}
	n.manager.listen = srv.Listen
	n.manager.ip4 = func() netip.Addr { ip4, _ := srv.TailscaleIPs(); return ip4 }
	n.manager.mu.Unlock()
	go watchMobileIdentity(w, n.manager)
}

func (n *nodeControl) close() {
	if n.manager != nil {
		n.manager.stop()
	}
	if n.file != nil {
		_ = n.file.Close()
	}
}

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
