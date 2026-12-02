import { write } from 'node:fs'
import { Socket } from 'node:net'
import { Writable } from 'node:stream'
import type { IPty } from 'node-pty'
import { MAX_QUEUED_INPUT_BYTES } from '../shared/terminal-input.ts'

export function createPtyInput(pty: IPty, onError: () => void) {
  if (process.platform === 'win32') {
    // shortcut: node-pty 1.1.0 exposes no write budget, use its ConPTY socket until an upstream API exists.
    if (!('_isReady' in pty) || typeof pty._isReady !== 'boolean' || !('_agent' in pty)
      || typeof pty._agent !== 'object' || pty._agent === null || !('inSocket' in pty._agent)
      || !(pty._agent.inSocket instanceof Socket)) throw new Error('ConPTY input socket unavailable')
    const socket = pty._agent.inSocket
    let deferred = 0
    return {
      writeInput(data: Buffer) {
        if (pty._isReady) deferred = 0
        if (!socket.writable || deferred + socket.writableLength + data.length > MAX_QUEUED_INPUT_BYTES) return false
        if (!pty._isReady) deferred += data.length
        pty.write(data)
        return true
      },
      close() {},
    }
  }

  if (!('fd' in pty) || typeof pty.fd !== 'number' || pty.fd < 0) throw new Error('PTY descriptor unavailable')
  const fd = pty.fd
  let retry: ReturnType<typeof setTimeout> | undefined
  // node-pty's Unix writer retries EAGAIN immediately. Own the queue and wait before retrying.
  const writer = new Writable({
    write(data: Buffer, _encoding, done) {
      let offset = 0
      const flush = () => {
        if (writer.destroyed) return
        write(fd, data, offset, (error, count) => {
          if (writer.destroyed) return
          if (error && error.code !== 'EAGAIN' && error.code !== 'EINTR') { done(error); return }
          if (error || count === 0) { retry = setTimeout(flush, 10); return }
          offset += count
          if (offset === data.length) done()
          else flush()
        })
      }
      flush()
    },
  })
  writer.on('error', onError)
  return {
    writeInput(data: Buffer) {
      if (!writer.writable || writer.writableLength + data.length > MAX_QUEUED_INPUT_BYTES) return false
      writer.write(data)
      return true
    },
    close() {
      clearTimeout(retry)
      writer.destroy()
    },
  }
}
