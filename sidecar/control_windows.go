//go:build windows

package main

import (
	"context"
	"tailscale.com/tsnet"
)

type nodeControl struct{}

func newNodeControl(context.Context, func()) *nodeControl { return &nodeControl{} }
func (*nodeControl) ready(*tsnet.Server, string)          {}
func (*nodeControl) close()                               {}

// Node's additional stdio descriptors are not guaranteed to map to CRT fd 7
// on Windows. Do not treat an unrelated handle as a parent-liveness pipe.
func watchParentControl(cancel func()) func() { return func() {} }
