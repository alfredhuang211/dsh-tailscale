//go:build !windows

package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// macOS limits sockaddr_un paths to 103 bytes; testing.TempDir often exceeds
// that limit, so use a short private temporary directory for Unix listeners.
func shortSocketPath(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "dmb-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "s")
}

type remoteConn struct {
	net.Conn
	remote net.Addr
}

func (c remoteConn) RemoteAddr() net.Addr { return c.remote }

type testListener struct {
	conns chan net.Conn
	done  chan struct{}
}

func (l *testListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}
func (l *testListener) Close() error   { close(l.done); return nil }
func (l *testListener) Addr() net.Addr { return &net.TCPAddr{} }

func TestMobileBridgeAcknowledgementAndClose(t *testing.T) {
	path := shortSocketPath(t)
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	listener := &testListener{make(chan net.Conn), make(chan struct{})}
	b := newMobileBridge(listener, path, "secret")
	go b.serve()
	client, accepted := net.Pipe()
	defer client.Close()
	listener.conns <- remoteConn{accepted, &net.TCPAddr{IP: net.ParseIP("100.101.102.103"), Port: 999}}
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	line, err := bufio.NewReader(peer).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var frame struct {
		Version   int
		Token     string
		RemoteIP4 string `json:"remoteIp4"`
	}
	if json.Unmarshal(line, &frame) != nil || frame.Version != 1 || frame.Token != "secret" || frame.RemoteIP4 != "100.101.102.103" {
		t.Fatalf("invalid frame: %s", line)
	}
	written := make(chan error, 1)
	go func() { _, err := client.Write([]byte("TLS")); written <- err }()
	select {
	case <-written:
		t.Fatal("read TLS before ACK")
	case <-time.After(30 * time.Millisecond):
	}
	if _, err := peer.Write([]byte("OK\n")); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, 3)
	if _, err := io.ReadFull(peer, data); err != nil || string(data) != "TLS" {
		t.Fatalf("data=%q err=%v", data, err)
	}
	if err := <-written; err != nil {
		t.Fatal(err)
	}
	if err := b.close(); err != nil {
		t.Fatal(err)
	}
	_ = client.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := client.Read(data); err == nil {
		t.Fatal("active connection survived close")
	}
}

func TestMobileBridgeRejectsInvalidSource(t *testing.T) {
	listener := &testListener{make(chan net.Conn), make(chan struct{})}
	b := newMobileBridge(listener, filepath.Join(t.TempDir(), "missing.sock"), "secret")
	go b.serve()
	client, accepted := net.Pipe()
	listener.conns <- remoteConn{accepted, &net.TCPAddr{IP: net.ParseIP("192.168.1.9"), Port: 999}}
	_ = client.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("non-tailnet source accepted")
	}
	_ = client.Close()
	if err := b.close(); err != nil {
		t.Fatal(err)
	}
}

func TestMobileBridgeRejectsInvalidAcknowledgement(t *testing.T) {
	path := shortSocketPath(t)
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	listener := &testListener{make(chan net.Conn), make(chan struct{})}
	b := newMobileBridge(listener, path, "secret")
	go b.serve()
	client, accepted := net.Pipe()
	listener.conns <- remoteConn{accepted, &net.TCPAddr{IP: net.ParseIP("100.100.100.100"), Port: 999}}
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	if _, err := bufio.NewReader(peer).ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}
	if _, err := peer.Write([]byte("NO\n")); err != nil {
		t.Fatal(err)
	}
	_ = client.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("invalid ACK accepted")
	}
	_ = client.Close()
	if err := b.close(); err != nil {
		t.Fatal(err)
	}
}
