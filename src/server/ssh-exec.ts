import type { Client, ClientChannel } from 'ssh2'

export type BoundedExecResult =
  | { ok: true; stdout: string; stderr: string; exitCode: number }
  | { ok: false; reason: 'unsupported' | 'timeout' | 'overflow' | 'closed' | 'error' }

export type BoundedExecOptions = {
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes?: number
}

export type ActiveExec = {
  promise: Promise<BoundedExecResult>
  cancel: () => void
}

// Execute a single bounded command on an independent SSH exec channel; never touches the interactive shell.
export function runBoundedExec(client: Client, command: string, options: BoundedExecOptions): ActiveExec {
  const maxStderr = options.maxStderrBytes ?? 2_048
  let settled = false
  let stream: ClientChannel | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolvePromise!: (result: BoundedExecResult) => void

  const finish = (result: BoundedExecResult) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    timer = undefined
    stream?.destroy()
    stream = undefined
    resolvePromise(result)
  }

  const promise = new Promise<BoundedExecResult>((resolve) => {
    resolvePromise = resolve
    timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), options.timeoutMs)
    timer.unref()
    try {
      client.exec(command, (error, channel) => {
        if (settled) { channel?.destroy(); return }
        if (error) { finish({ ok: false, reason: 'unsupported' }); return }
        stream = channel
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let overflow = false
        let exitCode = -1

        channel.on('exit', (code: number | null) => { exitCode = code ?? -1 })
        channel.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.length
          if (stdoutBytes > options.maxStdoutBytes) {
            overflow = true
            finish({ ok: false, reason: 'overflow' })
            return
          }
          stdoutChunks.push(chunk)
        })
        channel.stderr.on('data', (chunk: Buffer) => {
          if (stderrBytes >= maxStderr) return
          const remaining = maxStderr - stderrBytes
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
          stderrBytes += slice.length
          stderrChunks.push(slice)
        })
        channel.stderr.on('error', () => {})
        channel.on('error', () => finish({ ok: false, reason: 'error' }))
        channel.on('close', () => {
          if (settled || overflow) return
          finish({
            ok: true,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            exitCode,
          })
        })
      })
    } catch {
      finish({ ok: false, reason: 'unsupported' })
    }
  })

  return {
    promise,
    cancel: () => finish({ ok: false, reason: 'closed' }),
  }
}
