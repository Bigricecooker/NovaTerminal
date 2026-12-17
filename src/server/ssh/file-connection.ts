import ssh2, { type Client } from 'ssh2'
import type { KnownHosts } from '../known-hosts.ts'
import type { SshOptions } from '../../shared/terminal-protocol.ts'
import { connectSsh, type HostIdentity } from './connection.ts'
import { createSftpOperations } from '../sftp.ts'
import type { SftpEvent, SftpRequest } from '../../shared/sftp.ts'

export type FileAuthRequest = { type: 'file-auth'; requestId: string }

export function createFileConnection(primary: Client, knownHosts: KnownHosts, send: (event: SftpEvent | FileAuthRequest) => void) {
  let identity: HostIdentity | undefined
  let fallback = ''
  let pending: SftpRequest | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let dedicated: { client: Client; connection: ReturnType<typeof connectSsh>; ready: boolean } | undefined
  let active: ReturnType<typeof createSftpOperations> | undefined
  let closed = false

  function release() {
    clearTimeout(idle)
    const old = dedicated
    dedicated = undefined
    old?.connection.stop()
    old?.client.destroy()
  }

  function reject(error: string) {
    const request = pending
    pending = undefined
    if (request) send({ type: 'sftp-result', requestId: request.requestId, error })
  }

  function run(client: Client, mode: string) {
    const request = pending
    if (!request || closed) return
    pending = undefined
    const operation = createSftpOperations(client, (event) => {
      if (event.type === 'sftp-result') {
        active = undefined
        if (event.result?.kind === 'directory') event.result.connection = mode
        if (!closed && dedicated?.client === client) {
          idle = setTimeout(() => { if (!active && dedicated?.client === client) release() }, 120_000)
          idle.unref()
        }
      }
      send(event)
    })
    active = operation
    operation.request(request)
  }

  return {
    bind(pin: HostIdentity, reusable: boolean) { if (reusable) identity = pin },
    request(request: SftpRequest) {
      if (active || pending || closed) {
        send({ type: 'sftp-result', requestId: request.requestId, error: '文件连接不可用或正在使用。' })
        return
      }
      pending = request
      clearTimeout(idle)
      if (request.mode === 'shared' || !request.mode) {
        release()
        run(primary, '共享连接')
      } else if (!identity || !request.saved) {
        if (request.mode === 'dedicated') reject('当前认证方式无法安全建立独立文件连接。')
        else run(primary, '共享连接 · 认证不可复用')
      } else if (dedicated?.ready) run(dedicated.client, '独立连接')
      else if (fallback && request.mode === 'auto') run(primary, fallback)
      else send({ type: 'file-auth', requestId: request.requestId })
    },
    authorize(requestId: string, options: SshOptions | null, error?: string) {
      if (!pending || pending.requestId !== requestId || dedicated || !identity || closed) return
      if (!options) { reject(error ?? '无法重新获取文件连接认证信息。'); return }
      const client = new ssh2.Client()
      const connection = connectSsh(client, options, knownHosts, () => {}, (message, reason) => {
        if (dedicated?.client !== client) return
        release()
        if (pending?.mode === 'auto' && reason === 'handshake-timeout') {
          fallback = '共享连接 · 独立连接握手超时'
          run(primary, fallback)
        } else reject(message)
      }, () => {
        if (dedicated?.client !== client) return
        connection.started()
        dedicated.ready = true
        fallback = ''
        run(client, '独立连接')
      }, identity)
      dedicated = { client, connection, ready: false }
    },
    cancel() {
      if (pending) { release(); reject('已取消文件操作。') }
      active?.cancel()
    },
    async close() {
      closed = true
      pending = undefined
      clearTimeout(idle)
      try { await active?.close() } finally { release() }
    },
  }
}
