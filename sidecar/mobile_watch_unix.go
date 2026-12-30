//go:build !windows

package main

import (
	"net/netip"

	"tailscale.com/ipn"
)

type mobileWatcher interface {
	Next() (ipn.Notify, error)
	Close() error
}

func tailnetIPv4(addresses []netip.Addr) netip.Addr {
	for _, ip := range addresses {
		if ip.Is4() && netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
			return ip
		}
	}
	return netip.Addr{}
}

// watchMobileIdentity must be started from a newly established IPN bus watch
// with NotifyInitialState | NotifyInitialStatus. Losing that watch invalidates
// the grant; no restart follows without another explicit start request.
func watchMobileIdentity(w mobileWatcher, m *mobileManager) {
	defer w.Close()
	defer m.setIdentity(netip.Addr{})
	var current netip.Addr
	running := false
	initialized := false
	for {
		n, err := w.Next()
		if err != nil {
			return
		}
		if n.ErrMessage != nil || n.Suspended {
			return
		}
		if n.InitialStatus != nil {
			current = tailnetIPv4(n.InitialStatus.TailscaleIPs)
			initialized = true
		}
		if n.State != nil {
			running = *n.State == ipn.Running
		}
		if n.SelfChange != nil {
			addresses := make([]netip.Addr, 0, len(n.SelfChange.Addresses))
			for _, prefix := range n.SelfChange.Addresses {
				addresses = append(addresses, prefix.Addr())
			}
			current = tailnetIPv4(addresses)
		}
		if initialized && running {
			m.setIdentity(current)
		} else {
			m.setIdentity(netip.Addr{})
		}
	}
}
