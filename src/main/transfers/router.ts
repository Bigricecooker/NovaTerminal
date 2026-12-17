import { randomUUID } from 'node:crypto'
import type { SessionProcess } from '../sessions.ts'
import { record } from '../../shared/settings.ts'
import { sftpEvent, sftpRequest, type Checkpoint, type SftpProgress, type SftpRequest, type SftpResult } from '../../shared/sftp.ts'
import type { SshOptions } from '../../shared/terminal-protocol.ts'
import type { HostIdentity } from '../../server/ssh/connection.ts'
import { publicErrorMessage } from '../../shared/desktop-api.ts'

type Pending = {
  taskId: string; request: SftpRequest; worker: SessionProcess; sent: boolean
  resolve: (result: SftpResult) => void; reject: (error: Error) => void
}

export function createFileRouter(
  id: string, primary: SessionProcess, pin: HostIdentity | undefined,
  spawn: (() => SessionProcess) | undefined, credentials: () => SshOptions,
  progress: (event: SftpProgress, checkpoint?: Checkpoint, publishing?: boolean) => void, disposed: () => void,
) {
  let auxiliary: SessionProcess | undefined
  let ready = false
  let detached = false
  let fallback = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<string, Pending>()
  function release() {
    clearTimeout(timer)
    const worker = auxiliary
    auxiliary = undefined
    ready = false
    if (worker) {
      try { worker.postMessage({ type: 'close' }) } catch { worker.kill() }
      const kill = setTimeout(() => worker.kill(), 2500)
      kill.unref()
      worker.once('exit', () => clearTimeout(kill))
    }
  }
  function remove(job: Pending) {
    pending.delete(job.request.requestId)
    if (auxiliary && ![...pending.values()].some(item => item.worker === auxiliary)) {
      if (detached || !ready) release()
      else {
        clearTimeout(timer)
        timer = setTimeout(release, 120_000)
        timer.unref()
      }
    }
    if (detached && !pending.size) disposed()
  }
  function reject(job: Pending, message: string) {
    remove(job)
    const error = new Error(message)
    error.stack = message
    job.reject(error)
  }
  function dispatch(job: Pending) {
    if (job.sent) return
    job.sent = true
    try { job.worker.postMessage(job.request) }
    catch { reject(job, '文件进程不可用，传输已中断。') }
  }
  function receive(worker: SessionProcess, raw: unknown) {
    if (!sftpEvent(raw)) return
    const job = pending.get(raw.requestId)
    if (!job || job.worker !== worker || !job.sent) return
    if (raw.type === 'sftp-result' && raw.result) {
      const directory = job.request.operation === 'list' || job.request.operation === 'mkdir'
      if (directory !== (raw.result.kind === 'directory')) { reject(job, '文件响应类型无效。'); return }
    }
    if (raw.type === 'sftp-progress') {
      progress({ id, taskId: job.taskId, transferred: raw.transferred, total: raw.total }, raw.checkpoint, raw.publishing)
    } else if (raw.result) {
      if (raw.result.kind === 'directory' && job.request.mode) {
        raw.result.connection = worker !== primary ? '独立连接' : fallback ? fallback
          : !pin && job.request.mode === 'auto' ? '共享连接 · 认证不可复用' : '共享连接'
      }
      remove(job)
      job.resolve(raw.result)
    } else reject(job, raw.error ?? '文件操作失败。')
  }
  function failed(worker: SessionProcess, message: string, reason?: unknown) {
    if (worker !== auxiliary) return
    release()
    for (const job of pending.values()) {
      if (job.worker !== worker) continue
      if (!job.sent && !detached && (reason === 'connection-limit' || reason === 'handshake-timeout') && job.request.mode === 'auto') {
        fallback = reason === 'connection-limit' ? '共享连接 · 服务器限制额外连接' : '共享连接 · 独立连接握手超时'
        job.worker = primary
        dispatch(job)
      } else reject(job, message)
    }
  }
  function connect() {
    if (!spawn || !pin) throw new Error('当前认证无法建立独立文件连接。')
    const ssh = credentials()
    const worker = spawn()
    auxiliary = worker
    worker.once('exit', () => failed(worker, '文件进程已退出，传输中断，请核对文件状态。'))
    worker.on('message', raw => {
      if (auxiliary !== worker || !record(raw)) return
      if (raw.type === 'file-ready' && !ready) {
        fallback = ''
        ready = true
        clearTimeout(timer)
        for (const job of pending.values()) if (job.worker === worker) dispatch(job)
      } else if (raw.type === 'file-failed' && typeof raw.error === 'string') {
        failed(worker, raw.error.slice(0, 512), raw.reason)
      } else receive(worker, raw)
    })
    timer = setTimeout(() => failed(worker, '独立文件连接启动超时。'), 45_000)
    try { worker.postMessage({ type: 'connect', identity: pin, ssh }) }
    catch { release(); throw new Error('无法启动独立文件连接。') }
    return worker
  }
  function cancel(taskId?: string, browseOnly = false) {
    for (const job of pending.values()) {
      if (browseOnly && job.request.operation !== 'list') continue
      if (taskId && job.taskId !== taskId) continue
      if (!job.sent) reject(job, '已取消文件操作。')
      else {
        try { job.worker.postMessage({ type: 'sftp-cancel', requestId: job.request.requestId }) }
        catch { reject(job, '文件进程不可用，传输中断。') }
      }
    }
  }
  return {
    receive, cancel,
    pause(taskId: string) {
      const job = [...pending.values()].find(item => item.taskId === taskId)
      if (job?.sent) job.worker.postMessage({ type: 'sftp-pause', requestId: job.request.requestId })
    },
    request(operation: Omit<SftpRequest, 'type' | 'requestId'>, taskId: string = randomUUID()): Promise<SftpResult> {
      const request = { ...operation, type: 'sftp', requestId: randomUUID() }
      if (!sftpRequest(request) || detached || [...pending.values()].some(item => item.taskId === taskId)) throw new Error('文件操作参数无效。')
      if (pending.size >= 5 || (request.operation === 'list' && [...pending.values()].some(item => item.request.operation === 'list'))) {
        throw new Error('该会话正在处理其他文件操作。')
      }
      const separate = request.mode === 'dedicated' || (request.mode === 'auto' && pin && spawn && !fallback)
      let worker: SessionProcess
      try { worker = separate ? auxiliary ?? connect() : primary }
      catch (error) { throw new Error(publicErrorMessage(error, '无法重新读取安全存储或私钥文件。'), { cause: error }) }
      if (worker !== primary && ready) clearTimeout(timer)
      return new Promise((resolve, reject) => {
        const job = { taskId, request, worker, resolve, reject, sent: false }
        pending.set(request.requestId, job)
        if (worker === primary || ready) dispatch(job)
      })
    },
    backgroundAllowed() {
      const jobs = [...pending.values()].filter(job => job.request.operation !== 'list')
      return ready && jobs.length > 0 && jobs.every(job => job.worker === auxiliary && job.sent)
    },
    close(background = false) {
      detached = true
      for (const job of pending.values()) {
        if (background && job.worker === auxiliary && job.request.operation !== 'list') continue
        if (background && job.worker === auxiliary) cancel(job.taskId)
        if (pending.has(job.request.requestId)) reject(job, 'SSH 会话已关闭，文件操作已取消。')
      }
      if (!pending.size) { release(); disposed() }
    },
  }
}
