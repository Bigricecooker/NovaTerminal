import { createFileRouter } from './transfers/router.ts'
import { isHostIdentity, type HostIdentity } from '../server/ssh/connection.ts'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { MAX_BUFFER, MAX_SESSIONS, SSH_START_TIMEOUT, validateServerMessage, type SavedSshConnection, type SshOptions } from '../shared/terminal-protocol.ts'
import { publicErrorMessage, type DesktopEvent } from '../shared/desktop-api.ts'
import { desktopMessage, sessionId } from './security.ts'
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings.ts'
import type { InputMessage } from '../shared/terminal-input.ts'
import { sftpEvent, type SftpRequest, type SftpResult, type Checkpoint, type SftpProgress } from '../shared/sftp.ts'
import { remoteEvent, remoteRequest, type MonitorEvent, type RemoteRequest, type RemoteResult } from '../shared/remote-ops.ts'

export type RemoteOperation =
  | { operation: 'metrics' }
  | { operation: 'processes' }
  | { operation: 'signal'; reference: string; pid: number; signal: 'TERM' | 'KILL' }

export type SessionProcess = {
  postMessage: (message: unknown) => void
  kill: () => boolean
  on: (event: 'message', listener: (message: unknown) => void) => unknown
  once: (event: 'exit', listener: (code: number) => void) => unknown
}

type Session = {
  owner: number; worker?: SessionProcess; started: boolean; pending: number
  inputAt: number; inputCount: number; timer: ReturnType<typeof setTimeout>
  inputs: Map<number, (accepted: boolean) => void>
  saved?: SavedSshConnection; version?: string
  ssh?: boolean; ready?: boolean
  files?: ReturnType<typeof createFileRouter>; pin?: HostIdentity
  refs?: Map<string, number>; expires?: number
  monitor?: { subscription: string; requestId: string; emit: (event: MonitorEvent) => void }
  remote?: { requestId: string; resolve: (result: RemoteResult) => void; reject: (error: Error) => void }
}

export function createDesktopSessions(spawn: () => SessionProcess, deliver: (owner: number, event: DesktopEvent) => void, resolveSsh?: (reference: SavedSshConnection) => SshOptions, preferences: () => Pick<Settings, 'maxSessions' | 'shell' | 'directory'> & Partial<Pick<Settings, 'fileMode'>> = () => DEFAULT_SETTINGS, progress: (owner: number, event: SftpProgress, checkpoint?: Checkpoint, publishing?: boolean) => void = () => {}, spawnFile?: () => SessionProcess) {
  const key = randomBytes(32)
  const version = (options: SshOptions) => createHmac('sha256', key).update(JSON.stringify(options)).digest('hex')
  const sessions = new Map<string, Session>()
  const background = new Map<string, Session>()
  function newFileWorker() {
    if (!spawnFile) throw new Error('文件进程不可用。')
    const worker = spawnFile()
    workers.add(worker)
    worker.once('exit', () => workers.delete(worker))
    return worker
  }
  function target(current: Session) {
    if (!current.ready || !current.saved || !current.pin) return undefined
    const { host, port, username, assetId } = current.saved
    return createHash('sha256').update(JSON.stringify([host, port, username, assetId, current.pin.fingerprint])).digest('hex')
  }
  const slots = new Set<string>()
  // Closing workers retain their slot until exit, including native resource teardown.
  const workers = new Set<SessionProcess>()
  let nextInput = 0
  const close = (id: string) => {
    const current = sessions.get(id)
    if (!current) return
    sessions.delete(id)
    clearTimeout(current.timer)
    current.files?.close(background.has(id))
    current.remote?.reject(new Error('SSH 会话已关闭，远端操作已取消。'))
    delete current.remote
    for (const settle of current.inputs.values()) settle(false)
    current.inputs.clear()
    const worker = current.worker
    if (!worker) { slots.delete(id); deliver(current.owner, { id, closed: true }); return }
    try { worker.postMessage({ type: 'close' }) } catch { /* Worker already exited. */ }
    const timeout = setTimeout(() => worker.kill(), 2_500)
    timeout.unref()
    worker.once('exit', () => clearTimeout(timeout))
    deliver(current.owner, { id, closed: true })
  }
  const fail = (id: string, message: string) => {
    const current = sessions.get(id)
    if (current) deliver(current.owner, { id, message: { type: 'error', message } })
    close(id)
  }
  const owned = (owner: number, id: unknown) => {
    if (!sessionId(id)) throw new Error('Invalid terminal session')
    const current = sessions.get(id)
    if (!current || current.owner !== owner) throw new Error('Terminal session unavailable')
    return current
  }
  const writeInput = (id: string, current: Session, messages: InputMessage[]) => {
    if (Date.now() - current.inputAt >= 1_000) { current.inputAt = Date.now(); current.inputCount = 0 }
    const count = messages.reduce((total, message) => total + message.data.length, 0)
    // Reserve the whole paste before forwarding its first chunk, including bracket markers.
    const worker = current.worker
    if (!worker || !current.ready || current.inputs.size >= 128 || current.inputCount + count > 131_072) return false
    current.inputCount += count
    const reservedAt = current.inputAt
    const requestId = ++nextInput
    return new Promise<boolean>((resolve) => {
      current.inputs.set(requestId, (accepted) => {
        if (!accepted && current.inputAt === reservedAt) current.inputCount -= count
        resolve(accepted)
      })
      try { worker.postMessage({ type: 'input-batch', requestId, messages }) }
      catch { fail(id, '终端传输已关闭。') }
    })
  }
  const activate = (id: string, current: Session) => {
    const worker = spawn()
    current.worker = worker
    workers.add(worker)
    worker.once('exit', () => {
      workers.delete(worker)
      slots.delete(id)
      delete current.worker
      if (sessions.has(id)) fail(id, '终端会话进程已退出。')
    })
    worker.on('message', (raw) => {
      if (!sessions.has(id)) return
      if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'input-result') {
        if ('requestId' in raw && typeof raw.requestId === 'number' && 'accepted' in raw && typeof raw.accepted === 'boolean') {
          const settle = current.inputs.get(raw.requestId)
          current.inputs.delete(raw.requestId)
          settle?.(raw.accepted)
        }
        return
      }
      if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'file-identity') {
        if (!current.ready && !current.pin && 'identity' in raw && isHostIdentity(raw.identity)) current.pin = raw.identity
        return
      }
      if (sftpEvent(raw)) { current.files?.receive(worker, raw); return }
      if (remoteEvent(raw)) {
        const monitor = current.monitor
        if (monitor && raw.requestId === monitor.requestId) {
          if (raw.result?.kind === 'metrics') monitor.emit({ id, subscription: monitor.subscription, metrics: raw.result.metrics })
          else if (raw.error) monitor.emit({ id, subscription: monitor.subscription, error: raw.error })
          return
        }
        const pendingRemote = current.remote
        if (!pendingRemote || pendingRemote.requestId !== raw.requestId) return
        delete current.remote
        if (raw.error || !raw.result) {
          const error = new Error(raw.error ?? '远端操作响应无效。')
          error.stack = error.message
          pendingRemote.reject(error)
        } else {
          if (raw.result.kind === 'processes') {
            current.refs = new Map()
            current.expires = Date.now() + 30000
            for (const row of raw.result.list.processes) if (row.reference && row.pid > 1) current.refs.set(row.reference, row.pid)
          }
          pendingRemote.resolve(raw.result)
        }
        return
      }
      const message = validateServerMessage(raw)
      if (!message) { fail(id, '终端会话返回无效消息。'); return }
      if (message.type === 'output') {
        current.pending += message.data.length
        if (current.pending > MAX_BUFFER) { fail(id, '终端输出超过缓冲限制。'); return }
      }
      if (message.type === 'ready') { clearTimeout(current.timer); current.ready = true }
      deliver(current.owner, { id, message })
      if (message.type === 'exit' || message.type === 'error') close(id)
    })
  }
  return {
    open: (owner: number) => {
      if (slots.size >= Math.max(1, Math.min(8, preferences().maxSessions || MAX_SESSIONS))) throw new Error('会话数量已达上限，或上个会话仍在清理，请稍后重试。')
      const id = randomUUID()
      slots.add(id)
      const current: Session = {
        owner, started: false, pending: 0, inputAt: Date.now(), inputCount: 0, inputs: new Map(),
        timer: setTimeout(() => fail(id, '终端启动超时。'), 10_000),
      }
      sessions.set(id, current)
      return id
    },
    send: (owner: number, id: unknown, raw: unknown) => {
      const current = owned(owner, id)
      if (typeof id !== 'string') return false
      let message = desktopMessage(raw)
      if (Array.isArray(message)) {
        if (!current.started) { fail(id, '终端收到无效消息。'); return false }
        return writeInput(id, current, message)
      }
      if (!message || (message.type !== 'start' && !current.started)) { fail(id, '终端收到无效消息。'); return false }
      if (message.type === 'start') {
        if (current.started) { fail(id, '终端已经启动。'); return false }
        if (message.savedSsh) {
          try {
            if (!resolveSsh) throw new Error('No credential resolver')
            current.saved = message.savedSsh
            const ssh = resolveSsh(current.saved)
            current.version = version(ssh)
            message = { type: 'start', cols: message.cols, rows: message.rows, ssh }
          } catch (error) {
            fail(id, publicErrorMessage(error, '无法读取此连接的系统安全存储认证信息；请确认密钥库已解锁。旧连接或凭据失效时，请编辑连接并重新填写认证信息。'))
            return false
          }
        }
        if (!message.ssh) {
          const defaults = preferences()
          const cwd = message.cwd ?? defaults.directory
          message = { type: 'start', cols: message.cols, rows: message.rows, shell: defaults.shell, ...(cwd ? { cwd } : {}) }
        }
        current.started = true
        current.ssh = Boolean(message.ssh)
        try { activate(id, current) }
        catch { fail(id, '无法启动终端会话进程。'); return false }
        clearTimeout(current.timer)
        current.timer = setTimeout(() => fail(id, '终端连接超时。'), message.ssh ? SSH_START_TIMEOUT : 10_000)
      }
      if (message.type === 'ack') {
        if (message.count > current.pending) { fail(id, '终端输出确认无效。'); return false }
        current.pending -= message.count
      }
      if (message.type === 'probe-cwd' && (!current.ssh || !current.ready)) return true
      if (message.type === 'input') return writeInput(id, current, [message])
      try { current.worker?.postMessage(message); return true }
      catch { fail(id, '终端传输已关闭。'); return false }
    },
    target: (owner: number, id: string) => target(owned(owner, id)),
    matching: (owner: number, identity: string, preferred?: string) => {
      const matches = [...sessions].filter(([, current]) => current.owner === owner && target(current) === identity)
      return matches.find(([id]) => id === preferred)?.[0] ?? (matches.length === 1 ? matches[0]?.[0] : undefined)
    },
    sftpAvailable: (owner: number, id: unknown) => {
      const current = owned(owner, id)
      if (!current.ssh || !current.ready || !current.worker) throw new Error('文件传输仅适用于已连接的 SSH 会话。')
      return current.saved ? `${current.saved.host}:${current.saved.port}` : 'SSH'
    },
    sftp: (owner: number, id: unknown, operation: Omit<SftpRequest, 'type' | 'requestId'>, taskId?: string): Promise<SftpResult> => {
      const current = owned(owner, id)
      if (typeof id !== 'string' || !current.ssh || !current.ready || !current.worker) throw new Error('文件传输仅适用于已连接的 SSH 会话。')
      current.files ??= createFileRouter(id, current.worker, current.saved ? current.pin : undefined, spawnFile && newFileWorker, () => {
        if (!current.saved || !resolveSsh) throw new Error('无法重新读取认证信息。')
        const ssh = resolveSsh(current.saved)
        if (version(ssh) !== current.version) throw new Error('连接认证已变化，请重新连接终端。')
        return ssh
      }, (event, checkpoint, publishing) => progress(owner, event, checkpoint, publishing), () => background.delete(id))
      return current.files.request({ ...operation, mode: preferences().fileMode ?? 'auto' }, taskId)
    },
    cancelSftp: (owner: number, id: unknown, taskId?: string, browseOnly = false) => {
      const current = typeof id === 'string' && background.get(id) || owned(owner, id)
      if (current.owner === owner) current.files?.cancel(taskId, browseOnly)
    },
    pauseSftp: (owner: number, id: string, taskId: string) => owned(owner, id).files?.pause(taskId),
    canDetach: (owner: number, id: string) => owned(owner, id).files?.backgroundAllowed() ?? false,
    detach: (owner: number, id: string) => {
      const current = owned(owner, id)
      if (!current.files?.backgroundAllowed()) return false
      background.set(id, current)
      close(id)
      return true
    },
    monitor(owner: number, id: unknown, subscription: unknown, interval: unknown, emit: (event: MonitorEvent) => void) {
      const current = owned(owner, id)
      if (!current.ssh || !current.ready || !current.worker || !sessionId(subscription)) throw new Error('监控会话不可用。')
      if (interval === null) {
        if (current.monitor?.subscription === subscription) {
          current.worker.postMessage({ type: 'remote', operation: 'stop', requestId: current.monitor.requestId })
          delete current.monitor
        }
        return
      }
      const request = { type: 'remote', operation: 'monitor', requestId: randomUUID(), interval }
      if (!remoteRequest(request)) throw new Error('监控周期无效。')
      current.monitor = { subscription, requestId: request.requestId, emit }
      current.worker.postMessage(request)
    },
    remote: (owner: number, id: unknown, operation: RemoteOperation): Promise<RemoteResult> => {
      const current = owned(owner, id)
      if (!current.ssh || !current.ready || !current.worker) throw new Error('远端监控与进程管理仅适用于已连接的 SSH 会话。')
      if (current.remote) throw new Error('该会话正在执行其他远端请求，请稍候。')
      const request: RemoteRequest = { ...operation, type: 'remote', requestId: randomUUID() }
      if (!remoteRequest(request)) throw new Error('远端操作参数无效。')
      if (operation.operation === 'signal') {
        if (!current.expires || Date.now() >= current.expires || current.refs?.get(operation.reference) !== operation.pid) {
          throw new Error('进程记录已失效，请刷新后重新选择。')
        }
        current.refs.delete(operation.reference)
      }
      return new Promise((resolve, reject) => {
        current.remote = { requestId: request.requestId, resolve, reject }
        try { current.worker?.postMessage(request) }
        catch { delete current.remote; reject(new Error('SSH 会话进程不可用。')) }
      })
    },
    close: (owner: number, id: unknown) => {
      if (sessionId(id) && !sessions.has(id)) return
      owned(owner, id)
      if (typeof id === 'string') close(id)
    },
    closeOwner: (owner: number) => {
      for (const current of background.values()) if (current.owner === owner) current.files?.close()
      for (const [id, current] of sessions) if (current.owner === owner) close(id)
    },
    dispose: () => { for (const id of sessions.keys()) close(id) },
    shutdown: async () => {
      for (const current of background.values()) current.files?.close()
      for (const id of sessions.keys()) close(id)
      await Promise.all([...workers].map((worker) => new Promise<void>((done) => {
        const timeout = setTimeout(() => { worker.kill(); done() }, 4_000)
        worker.once('exit', () => { clearTimeout(timeout); done() })
      })))
    },
    count: () => sessions.size,
  }
}
