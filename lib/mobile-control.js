/** Private framed control over the managed sidecar's inherited duplex pipe. */
export function createMobileControl(stream, onFailure) {
  let pending
  let nextId = 0
  let bridgeId
  let buffer = ''
  let closed = false
  const fail = (message = 'sidecar control closed') => {
    if (closed) return
    closed = true
    if (pending) { clearTimeout(pending.timer); pending.reject(new Error(typeof message === 'string' ? message : 'sidecar control closed')); pending = undefined }
    stream.destroy()
    onFailure()
  }
  stream.on('data', data => {
    buffer += data.toString('utf8')
    if (buffer.length > 8192) { fail(); stream.destroy(); return }
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      let event
      try { event = JSON.parse(line) } catch { fail(); stream.destroy(); return }
      if (event?.event === 'bridge_stopped') {
        if (!Number.isSafeInteger(event.bridgeId) || event.bridgeId < 1) { fail(); stream.destroy(); return }
        if (event.bridgeId === bridgeId || (pending?.op === 'start' && event.bridgeId === pending.id)) {
          if (event.bridgeId === bridgeId) bridgeId = undefined
          if (event.bridgeId === pending?.id) pending.stopped = true
          onFailure()
        }
        continue
      }
      if (!pending || event?.id !== pending.id || typeof event.ok !== 'boolean') { fail(); stream.destroy(); return }
      const current = pending
      pending = undefined
      clearTimeout(current.timer)
      if (event.ok && current.op === 'start' && !current.stopped) bridgeId = current.id
      if (event.ok && current.op === 'stop') bridgeId = undefined
      if (event.ok) current.resolve()
      else current.reject(new Error('sidecar bridge request failed'))
    }
  })
  stream.on('error', fail)
  stream.on('close', fail)
  stream.on('end', fail)
  return {
    get closed() { return closed },
    command(op, fields = {}) {
      if (closed || pending) return Promise.reject(new Error('sidecar control unavailable'))
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => { fail('sidecar bridge protocol timed out; helper may be incompatible'); stream.destroy() }, 10_000)
        pending = { id, op, resolve, reject, timer }
        stream.write(JSON.stringify({ id, op, ...fields }) + '\n', error => { if (error) { fail(); stream.destroy() } })
      })
    },
    close() { fail(); stream.destroy() }
  }
}
