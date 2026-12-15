//go:build windows

package main

// Node's additional stdio descriptors are not guaranteed to map to CRT fd 7
// on Windows. Do not treat an unrelated handle as a parent-liveness pipe.
func watchParentControl(cancel func()) func() { return func() {} }
