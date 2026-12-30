//go:build !windows

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"sync"
	"time"
)

// mobileBridge owns only an already-bound tsnet listener and an instance-bound
// Unix socket. It never dials a TCP target or interprets the TLS stream.
type mobileBridge struct {
	listener    net.Listener
	path, token string
	ctx         context.Context
	cancel      context.CancelFunc
	mu          sync.Mutex
	closed      bool
	active      int
	connections map[net.Conn]struct{}
	wg          sync.WaitGroup
	done        chan struct{}
	stopOnce    sync.Once
}

func newMobileBridge(listener net.Listener, path, token string) *mobileBridge {
	ctx, cancel := context.WithCancel(context.Background())
	return &mobileBridge{listener: listener, path: path, token: token, ctx: ctx, cancel: cancel, connections: make(map[net.Conn]struct{}), done: make(chan struct{})}
}

// serve returns when admission terminates. Close must still be called to drain
// established streams, including on unexpected listener failure.
func (b *mobileBridge) serve() error {
	defer close(b.done)
	for {
		conn, err := b.listener.Accept()
		if err != nil {
			b.mu.Lock()
			closed := b.closed
			b.mu.Unlock()
			if closed {
				return nil
			}
			return err
		}
		b.mu.Lock()
		if b.closed || b.active >= 64 {
			b.mu.Unlock()
			_ = conn.Close()
			continue
		}
		b.connections[conn] = struct{}{}
		b.active++
		b.wg.Add(1)
		b.mu.Unlock()
		go b.forward(conn)
	}
}

func (b *mobileBridge) forward(source net.Conn) {
	defer b.wg.Done()
	defer func() {
		_ = source.Close()
		b.mu.Lock()
		delete(b.connections, source)
		b.active--
		b.mu.Unlock()
	}()
	host, _, err := net.SplitHostPort(source.RemoteAddr().String())
	if err != nil {
		return
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.Is4() || !netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
		return
	}
	ctx, cancel := context.WithTimeout(b.ctx, 5*time.Second)
	defer cancel()
	target, err := (&net.Dialer{}).DialContext(ctx, "unix", b.path)
	if err != nil {
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		_ = target.Close()
		return
	}
	b.connections[target] = struct{}{}
	b.mu.Unlock()
	defer func() {
		_ = target.Close()
		b.mu.Lock()
		delete(b.connections, target)
		b.mu.Unlock()
	}()
	_ = target.SetDeadline(time.Now().Add(5 * time.Second))
	frame, err := json.Marshal(struct {
		Version   int    `json:"version"`
		Token     string `json:"token"`
		RemoteIP4 string `json:"remoteIp4"`
	}{1, b.token, ip.String()})
	if err != nil || len(frame) > 1023 {
		return
	}
	frame = append(frame, '\n')
	if _, err = io.Copy(target, bytes.NewReader(frame)); err != nil {
		return
	}
	ack := make([]byte, 3)
	if _, err = io.ReadFull(target, ack); err != nil || string(ack) != "OK\n" {
		return
	}
	_ = target.SetDeadline(time.Time{})
	// Until the capability ACK, do not read any bytes from source: the Mobile
	// side must hand the raw socket to TLS without pre-reading ClientHello.
	done := make(chan struct{}, 1)
	go func() { _, _ = io.Copy(target, source); done <- struct{}{} }()
	_, _ = io.Copy(source, target)
	_ = source.Close()
	_ = target.Close()
	<-done
}

func (b *mobileBridge) close() error {
	b.stopOnce.Do(func() {
		b.cancel()
		b.mu.Lock()
		b.closed = true
		_ = b.listener.Close()
		for conn := range b.connections {
			_ = conn.Close()
		}
		b.mu.Unlock()
	})
	<-b.done
	b.wg.Wait()
	return nil
}
