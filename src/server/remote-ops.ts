import { PROCESS_IDENTITIES, processReferences } from './process-identity.ts'
import { startStream } from './monitoring/stream.ts'
import type { Client } from 'ssh2'
import {
  METRICS_SECTION_PREFIX,
  parseMetricsOutput,
  parseProcessOutput,
  sanitizeText,
  validPid,
  validSignal,
  type MetricsSampleState,
  type RemoteEvent,
  type RemoteRequest,
} from '../shared/remote-ops.ts'
import { runBoundedExec, type ActiveExec } from './ssh-exec.ts'

const EXEC_TIMEOUT_MS = 4_000
const MAX_METRICS_BYTES = 65_536
const MAX_PROCESSES_BYTES = 262_144

// Read-only POSIX snapshot command; avoids nested quotes and backslashes for POSIX/fish/csh login shells.
const METRICS_COMMAND = `sh -c 'P=${METRICS_SECTION_PREFIX}; echo "\${P}UNAME"; uname -s 2>/dev/null || echo; uname -r 2>/dev/null || echo; uname -m 2>/dev/null || echo; uname -n 2>/dev/null || echo; echo "\${P}UPTIME"; [ -r /proc/uptime ] && cat /proc/uptime 2>/dev/null; echo "\${P}LOADAVG"; [ -r /proc/loadavg ] && cat /proc/loadavg 2>/dev/null; echo "\${P}STAT"; [ -r /proc/stat ] && head -n 1 /proc/stat 2>/dev/null; echo "\${P}MEMINFO"; [ -r /proc/meminfo ] && cat /proc/meminfo 2>/dev/null; echo "\${P}DF"; LC_ALL=C df -Pk 2>/dev/null; echo "\${P}NET"; [ -r /proc/net/dev ] && cat /proc/net/dev 2>/dev/null; exit 0'`

// Read-only process snapshot with BusyBox compact fallback.
const PROCESSES_COMMAND = `sh -c 'if LC_ALL=C ps -eo pid=,ppid=,user=,pcpu=,pmem=,rss=,stat=,etime=,args= >/dev/null 2>&1; then echo EXTENDED; LC_ALL=C ps -eo pid=,ppid=,user=,pcpu=,pmem=,rss=,stat=,etime=,args= 2>/dev/null; elif command -v ps >/dev/null 2>&1; then echo COMPACT; LC_ALL=C ps -o pid,ppid,user,stat,args 2>/dev/null | tail -n +2; else exit 127; fi'`

function mapExecFailure(reason: 'unsupported' | 'timeout' | 'overflow' | 'closed' | 'error'): string {
  switch (reason) {
    case 'unsupported': return '服务器未开启 SSH exec 通道，无法获取远端数据。'
    case 'timeout': return '远端数据采集超时，请检查服务器负载或网络。'
    case 'overflow': return '远端返回数据超出安全上限，已中止读取。'
    case 'closed': return 'SSH 会话已关闭，操作已取消。'
    default: return '远端执行失败，请稍后重试。'
  }
}

function mapSignalError(stderr: string): string {
  const detail = sanitizeText(stderr, 200).toLowerCase()
  if (/not permitted|permission denied|eperm/.test(detail)) return '权限不足，无法终止该进程（不会自动提权）。'
  if (/no such process|esrch/.test(detail)) return '目标进程已不存在。'
  return '发送终止信号失败，请检查进程状态与当前用户权限。'
}

export function createRemoteOperations(client: Client, send: (event: RemoteEvent) => void) {
  const references = processReferences()
  let monitor: { id: string; close: () => void } | undefined
  let closed = false
  let active: ActiveExec | undefined
  let previousSample: MetricsSampleState | undefined

  const close = () => {
    closed = true
    monitor?.close()
    previousSample = undefined
    active?.cancel()
    active = undefined
  }

  const request = (req: RemoteRequest) => {
    if (closed) {
      send({ type: 'remote-result', requestId: req.requestId, error: 'SSH 会话已关闭。' })
      return
    }
    if (req.operation === 'stop') {
      if (monitor?.id === req.requestId) { monitor.close(); monitor = undefined; previousSample = undefined }
      return
    }
    if (req.operation === 'monitor') {
      monitor?.close()
      previousSample = undefined
      const requestId = req.requestId
      monitor = { id: requestId, close: startStream(client, req.interval,
        metrics => send({ type: 'remote-result', requestId, result: { kind: 'metrics', metrics } }),
        error => send({ type: 'remote-result', requestId, error })) }
      return
    }
    if (active) {
      send({ type: 'remote-result', requestId: req.requestId, error: '当前会话已有远端操作正在执行。' })
      return
    }

    if (req.operation === 'metrics') {
      const current = runBoundedExec(client, METRICS_COMMAND, { timeoutMs: EXEC_TIMEOUT_MS, maxStdoutBytes: MAX_METRICS_BYTES })
      active = current
      void current.promise.then((outcome) => {
        if (active === current) active = undefined
        if (closed) return
        if (!outcome.ok) { send({ type: 'remote-result', requestId: req.requestId, error: mapExecFailure(outcome.reason) }); return }
        const parsed = parseMetricsOutput(outcome.stdout, Date.now(), previousSample)
        previousSample = parsed.sample
        send({ type: 'remote-result', requestId: req.requestId, result: { kind: 'metrics', metrics: parsed.metrics } })
      })
      return
    }

    if (req.operation === 'processes') {
      const execute = (command: string) => {
        active = runBoundedExec(client, command, { timeoutMs: EXEC_TIMEOUT_MS, maxStdoutBytes: MAX_PROCESSES_BYTES })
        return active.promise
      }
      const snapshot = async () => {
        const before = await execute(PROCESS_IDENTITIES)
        if (closed) return
        const outcome = await execute(PROCESSES_COMMAND)
        if (closed) return
        if (!outcome.ok) { send({ type: 'remote-result', requestId: req.requestId, error: mapExecFailure(outcome.reason) }); return }
        if (outcome.exitCode !== 0) {
          send({ type: 'remote-result', requestId: req.requestId, error: '远端系统无法读取 ps 进程列表。' })
          return
        }
        const list = parseProcessOutput(outcome.stdout, Date.now())
        if (before.ok && before.exitCode === 0) {
          const after = await execute(PROCESS_IDENTITIES)
          if (closed) return
          if (after.ok && after.exitCode === 0) references.attach(list, before.stdout, after.stdout)
        }
        send({ type: 'remote-result', requestId: req.requestId, result: { kind: 'processes', list } })
      }
      void snapshot().finally(() => { active = undefined })
      return
    }

    const command = validPid(req.pid) && validSignal(req.signal) && references.take(req.reference, req.pid, req.signal)
    if (!command) {
      send({ type: 'remote-result', requestId: req.requestId, error: '进程记录已过期，请刷新后重新选择。' })
      return
    }
    const current = runBoundedExec(client, command, { timeoutMs: EXEC_TIMEOUT_MS, maxStdoutBytes: 2_048 })
    active = current
    void current.promise.then((outcome) => {
      if (active === current) active = undefined
      if (closed) return
      if (!outcome.ok || outcome.exitCode < 0) {
        send({ type: 'remote-result', requestId: req.requestId, error: '信号发送结果不明，请刷新核对，不会自动重发。' })
        return
      }
      if (outcome.exitCode === 125) {
        send({ type: 'remote-result', requestId: req.requestId, error: '目标进程已变化或无法验证，请刷新后重新选择。' })
        return
      }
      if (outcome.exitCode !== 0) {
        send({ type: 'remote-result', requestId: req.requestId, error: mapSignalError(outcome.stderr) })
        return
      }
      send({ type: 'remote-result', requestId: req.requestId, result: { kind: 'signal', pid: req.pid, signal: req.signal } })
    })
  }

  return { request, close }
}
