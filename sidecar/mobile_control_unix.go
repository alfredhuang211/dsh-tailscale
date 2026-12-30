//go:build !windows

package main

import (
	"bufio"
	"encoding/json"
	"io"
	"sync"
)

// mobileControl handles only a private inherited duplex stream, never a TCP or
// HTTP endpoint. Its lifetime is bounded by the parent control connection.
type mobileControl struct {
	stream  io.ReadWriter
	manager *mobileManager
	writeMu sync.Mutex
}

type mobileCommand struct {
	ID                 uint64 `json:"id"`
	Op                 string `json:"op"`
	ExpectedTailnetIP4 string `json:"expectedTailnetIp4"`
	Port               int    `json:"port"`
	SocketPath         string `json:"socketPath"`
	Token              string `json:"token"`
}

func (c *mobileControl) reply(id uint64, ok bool, code string) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return json.NewEncoder(c.stream).Encode(struct {
		ID   uint64 `json:"id"`
		OK   bool   `json:"ok"`
		Code string `json:"code,omitempty"`
	}{id, ok, code})
}

func (c *mobileControl) notifyFailure(id uint64) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return json.NewEncoder(c.stream).Encode(struct {
		Event string `json:"event"`
		ID    uint64 `json:"bridgeId"`
	}{"bridge_stopped", id})
}

func (c *mobileControl) run() {
	defer c.manager.stop()
	scanner := bufio.NewScanner(c.stream)
	scanner.Buffer(make([]byte, 1024), 4096)
	for scanner.Scan() {
		var cmd mobileCommand
		if json.Unmarshal(scanner.Bytes(), &cmd) != nil || cmd.ID == 0 {
			return
		}
		switch cmd.Op {
		case "start":
			if c.manager.start(cmd.ID, cmd.ExpectedTailnetIP4, cmd.Port, cmd.SocketPath, cmd.Token) != nil {
				if c.reply(cmd.ID, false, "start_failed") != nil {
					return
				}
			} else if c.reply(cmd.ID, true, "") != nil {
				return
			}
		case "stop":
			c.manager.stop()
			if c.reply(cmd.ID, true, "") != nil {
				return
			}
		default:
			if c.reply(cmd.ID, false, "invalid_command") != nil {
				return
			}
		}
	}
}
