import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Duplex } from 'node:stream'
import { createMobileControl } from '../lib/mobile-control.js'

function stream() {
  const writes = []
  const io = new Duplex({ read() {}, write(chunk, _, cb) { writes.push(chunk.toString()); cb() } })
  return { io, writes }
}

test('control matches replies and handles bridge failure notification', async () => {
  const { io, writes } = stream()
  let failures = 0
  const control = createMobileControl(io, () => failures++)
  const command = control.command('start', { token: 'private' })
  assert.equal(JSON.parse(writes[0]).token, 'private')
  io.push('{"event":"bridge_stopped","bridgeId":1}\n{"id":1,"ok":true}\n')
  await command
  assert.equal(failures, 1)
  control.close()
})

test('closing a pending control rejects and disables further commands', async () => {
  const { io } = stream()
  const control = createMobileControl(io, () => {})
  const pending = control.command('start')
  control.close()
  await assert.rejects(pending, /closed/)
  await assert.rejects(control.command('stop'), /unavailable/)
  assert.equal(control.closed, true)
})

test('delayed old failure cannot invalidate a replacement bridge', async () => {
  const { io } = stream()
  let failures = 0
  const control = createMobileControl(io, () => failures++)
  const first = control.command('start')
  io.push('{"id":1,"ok":true}\n')
  await first
  const stop = control.command('stop')
  io.push('{"id":2,"ok":true}\n')
  await stop
  const replacement = control.command('start')
  io.push('{"event":"bridge_stopped","bridgeId":1}\n{"id":3,"ok":true}\n')
  await replacement
  assert.equal(failures, 0)
  io.push('{"event":"bridge_stopped","bridgeId":3}\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failures, 1)
  control.close()
})

test('unidentified failure closes control rather than attributing it to a bridge', async () => {
  const { io } = stream()
  let failures = 0
  const control = createMobileControl(io, () => failures++)
  io.push('{"event":"bridge_stopped"}\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(control.closed, true)
  assert.equal(failures, 1)
})

test('rejected replacement retains the old bridge identity', async () => {
  const { io } = stream()
  let failures = 0
  const control = createMobileControl(io, () => failures++)
  const start = control.command('start')
  io.push('{"id":1,"ok":true}\n')
  await start
  const replacement = control.command('start')
  io.push('{"id":2,"ok":false}\n')
  await assert.rejects(replacement, /request failed/)
  io.push('{"event":"bridge_stopped","bridgeId":1}\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failures, 1)
  control.close()
})

test('unresponsive old helper fails closed with a compatibility error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { io } = stream()
  const control = createMobileControl(io, () => {})
  const start = control.command('start')
  t.mock.timers.tick(10_000)
  await assert.rejects(start, /protocol timed out; helper may be incompatible/)
  assert.equal(control.closed, true)
  assert.equal(io.destroyed, true)
})

test('read-side EOF destroys the writable side too', async () => {
  const { io } = stream()
  let failures = 0
  const control = createMobileControl(io, () => failures++)
  io.push(null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(control.closed, true)
  assert.equal(io.destroyed, true)
  assert.equal(failures, 1)
})
