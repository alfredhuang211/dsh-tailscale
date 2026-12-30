//go:build !windows

package main

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"path/filepath"
	"regexp"
	"sync"
)

// mobileManager serializes ownership of the optional listener. The caller must
// stop it when its independent tsnet identity watch terminates or changes.
type mobileManager struct {
	mu           sync.Mutex
	bridge       *mobileBridge
	bridgeID     uint64
	validated    netip.Addr
	reservedPort int
	listen       func(string, string) (net.Listener, error)
	ip4          func() netip.Addr
	onFailure    func(uint64)
}

var mobileTokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

func (m *mobileManager) start(id uint64, expected string, port int, path, token string) error {
	ip, err := netip.ParseAddr(expected)
	if err != nil || !ip.Is4() || !netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
		return errors.New("invalid tailnet IPv4")
	}
	if port < 1 || port > 65535 || !filepath.IsAbs(path) || !mobileTokenPattern.MatchString(token) {
		return errors.New("invalid bridge parameters")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if port == m.reservedPort {
		return errors.New("port reserved by existing listener")
	}
	if m.bridge != nil {
		return errors.New("mobile bridge already active")
	}
	if m.validated != ip || m.ip4() != ip {
		return errors.New("tailnet IPv4 changed")
	}
	ln, err := m.listen("tcp", net.JoinHostPort(expected, fmt.Sprint(port)))
	if err != nil {
		return fmt.Errorf("mobile listener: %w", err)
	}
	if m.validated != ip || m.ip4() != ip {
		_ = ln.Close()
		return errors.New("tailnet IPv4 changed")
	}
	b := newMobileBridge(ln, path, token)
	m.bridge = b
	m.bridgeID = id
	go func() {
		if err := b.serve(); err != nil {
			_ = b.close()
			m.mu.Lock()
			wasCurrent := m.bridge == b
			if m.bridge == b {
				m.bridge = nil
			}
			m.mu.Unlock()
			if wasCurrent && m.onFailure != nil {
				m.onFailure(id)
			}
		}
	}()
	return nil
}

// setIdentity is called by the continuous tsnet status watcher. Any loss or
// change invalidates the current grant; it is never automatically restarted.
func (m *mobileManager) setIdentity(ip netip.Addr) {
	m.mu.Lock()
	changed := m.validated != ip
	m.validated = ip
	stopped := changed && m.bridge != nil
	id := m.bridgeID
	if stopped {
		_ = m.bridge.close()
		m.bridge = nil
	}
	m.mu.Unlock()
	if stopped && m.onFailure != nil {
		m.onFailure(id)
	}
}

func (m *mobileManager) stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.bridge != nil {
		_ = m.bridge.close()
		m.bridge = nil
	}
}
