import { formatFileSize } from './sftp.ts'

export const REMOTE_CHANNELS = {
  start: 'remote:start-monitor', stop: 'remote:stop-monitor', sample: 'remote:sample',
  metrics: 'remote:metrics',
  processes: 'remote:processes',
  signal: 'remote:signal',
} as const

export const MAX_REMOTE_DISKS = 32
export const MAX_REMOTE_PROCESSES = 300
export const MAX_PID = 4_194_304
export const MAX_COMMAND_LENGTH = 512
export const METRICS_SECTION_PREFIX = '__NOVA_SECTION__:'

export type ProcessSignal = 'TERM' | 'KILL'

export type DiskMetric = {
  mount: string
  usedBytes: number
  totalBytes: number
  percent: number
}

export type NetworkMetric = {
  rxBytes: number
  txBytes: number
  rxRate: number | null
  txRate: number | null
  interfaces: number
}

export type MemoryMetric = {
  usedBytes: number
  totalBytes: number
  swapUsedBytes: number
  swapTotalBytes: number
}

export type RemoteMetrics = {
  sampledAt: number
  os: string | null
  kernel: string | null
  hostname: string | null
  linux: boolean
  uptimeSeconds: number | null
  loadAverage: [number, number, number] | null
  cpuPercent: number | null
  memory: MemoryMetric | null
  disks: DiskMetric[]
  network: NetworkMetric | null
}

export type RemoteProcess = {
  reference?: string
  pid: number
  ppid: number
  user: string
  cpuPercent: number | null
  memoryPercent: number | null
  rssBytes: number | null
  stat: string
  elapsed: string
  command: string
}

export type RemoteProcessList = {
  sampledAt: number
  total: number
  truncated: boolean
  processes: RemoteProcess[]
}

export type RemoteResult =
  | { kind: 'metrics'; metrics: RemoteMetrics }
  | { kind: 'processes'; list: RemoteProcessList }
  | { kind: 'signal'; pid: number; signal: ProcessSignal }

export type RemoteRequest =
  | { type: 'remote'; requestId: string; operation: 'monitor'; interval: number }
  | { type: 'remote'; requestId: string; operation: 'stop' }
  | { type: 'remote'; requestId: string; operation: 'metrics' }
  | { type: 'remote'; requestId: string; operation: 'processes' }
  | { type: 'remote'; requestId: string; operation: 'signal'; reference: string; pid: number; signal: ProcessSignal }

export type RemoteEvent = {
  type: 'remote-result'
  requestId: string
  result?: RemoteResult
  error?: string
}

export type MonitorEvent = { id: string; subscription: string; metrics?: RemoteMetrics; error?: string }
export type DesktopRemoteApi = {
  startMonitor: (id: string, subscription: string, interval: number) => Promise<void>
  stopMonitor: (id: string, subscription: string) => Promise<void>
  onMetrics: (receive: (event: MonitorEvent) => void) => () => void
  metrics: (id: string) => Promise<RemoteMetrics>
  processes: (id: string) => Promise<RemoteProcessList>
  signalProcess: (id: string, pid: number, signal: ProcessSignal, reference: string) => Promise<void>
}

export type CpuSample = { total: number; idle: number }
export type NetworkSample = { rxBytes: number; txBytes: number; sampledAt: number }
export type MetricsSampleState = { cpu?: CpuSample; network?: NetworkSample }

const VIRTUAL_FS = new Set(['tmpfs', 'devtmpfs', 'udev', 'overlay', 'squashfs', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'none', 'efivarfs', 'devfs', 'shm', 'nsfs', 'ramfs'])
const SKIPPED_MOUNT_PREFIXES = ['/proc', '/sys', '/dev', '/run', '/snap']

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function boundedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !/\p{Cc}/u.test(value)
}

export function sanitizeText(value: string, maxLength: number): string {
  // Collapse control characters and line breaks so untrusted remote output cannot spoof UI layout.
  const cleaned = value.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned
}

export function validPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_PID
}

export function validReference(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
}

export function validSignal(value: unknown): value is ProcessSignal {
  return value === 'TERM' || value === 'KILL'
}

export function remoteRequest(value: unknown): value is RemoteRequest {
  if (!record(value) || value.type !== 'remote' || typeof value.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.requestId)) return false
  if (value.operation === 'monitor') return typeof value.interval === 'number' && [3000, 5000, 10000].includes(value.interval)
  if (value.operation === 'stop') return true
  if (value.operation === 'metrics' || value.operation === 'processes') return true
  return value.operation === 'signal' && validReference(value.reference) && validPid(value.pid) && value.pid > 1 && validSignal(value.signal)
}

function validDisk(value: unknown): value is DiskMetric {
  return record(value) && boundedText(value.mount, 512) && value.mount.length > 0
    && nonNegativeInt(value.usedBytes) && nonNegativeInt(value.totalBytes) && value.totalBytes > 0
    && finiteNumber(value.percent) && value.percent >= 0 && value.percent <= 100
}

function validMemory(value: unknown): value is MemoryMetric {
  return record(value) && nonNegativeInt(value.usedBytes) && nonNegativeInt(value.totalBytes)
    && nonNegativeInt(value.swapUsedBytes) && nonNegativeInt(value.swapTotalBytes)
}

function validNetwork(value: unknown): value is NetworkMetric {
  return record(value) && nonNegativeInt(value.rxBytes) && nonNegativeInt(value.txBytes)
    && (value.rxRate === null || nonNegativeInt(value.rxRate))
    && (value.txRate === null || nonNegativeInt(value.txRate))
    && nonNegativeInt(value.interfaces)
}

function validMetrics(value: unknown): value is RemoteMetrics {
  if (!record(value) || !nonNegativeInt(value.sampledAt) || typeof value.linux !== 'boolean') return false
  if (value.os !== null && !boundedText(value.os, 128)) return false
  if (value.kernel !== null && !boundedText(value.kernel, 128)) return false
  if (value.hostname !== null && !boundedText(value.hostname, 253)) return false
  if (value.uptimeSeconds !== null && (!finiteNumber(value.uptimeSeconds) || value.uptimeSeconds < 0)) return false
  if (value.loadAverage !== null && (!Array.isArray(value.loadAverage) || value.loadAverage.length !== 3 || !value.loadAverage.every((n) => finiteNumber(n) && n >= 0))) return false
  if (value.cpuPercent !== null && (!finiteNumber(value.cpuPercent) || value.cpuPercent < 0 || value.cpuPercent > 100)) return false
  if (value.memory !== null && !validMemory(value.memory)) return false
  if (value.network !== null && !validNetwork(value.network)) return false
  return Array.isArray(value.disks) && value.disks.length <= MAX_REMOTE_DISKS && value.disks.every(validDisk)
}

function validProcess(value: unknown): value is RemoteProcess {
  return record(value)
    && validPid(value.pid) && (value.reference === undefined || validReference(value.reference))
    && nonNegativeInt(value.ppid) && value.ppid <= MAX_PID
    && boundedText(value.user, 64)
    && (value.cpuPercent === null || (finiteNumber(value.cpuPercent) && value.cpuPercent >= 0))
    && (value.memoryPercent === null || (finiteNumber(value.memoryPercent) && value.memoryPercent >= 0))
    && (value.rssBytes === null || nonNegativeInt(value.rssBytes))
    && boundedText(value.stat, 32)
    && boundedText(value.elapsed, 64)
    && boundedText(value.command, MAX_COMMAND_LENGTH)
}

function validProcessList(value: unknown): value is RemoteProcessList {
  return record(value) && nonNegativeInt(value.sampledAt) && nonNegativeInt(value.total)
    && typeof value.truncated === 'boolean'
    && Array.isArray(value.processes) && value.processes.length <= MAX_REMOTE_PROCESSES
    && value.processes.every(validProcess)
}

export function remoteEvent(value: unknown): value is RemoteEvent {
  if (!record(value) || value.type !== 'remote-result' || typeof value.requestId !== 'string') return false
  if (typeof value.error === 'string') return value.error.length <= 512 && value.result === undefined
  const result = value.result
  if (!record(result)) return false
  if (result.kind === 'metrics') return validMetrics(result.metrics)
  if (result.kind === 'processes') return validProcessList(result.list)
  return result.kind === 'signal' && validPid(result.pid) && validSignal(result.signal)
}

function parsePercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10
}

function parseSections(output: string): Map<string, string[]> {
  const sections = new Map<string, string[]>()
  let current: string[] | undefined
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.startsWith(METRICS_SECTION_PREFIX)) {
      const name = rawLine.slice(METRICS_SECTION_PREFIX.length).trim()
      current = []
      sections.set(name, current)
      continue
    }
    current?.push(rawLine)
  }
  return sections
}

function parseCpuStat(lines: string[]): CpuSample | undefined {
  const line = lines.find((entry) => /^cpu\s+/.test(entry))
  if (!line) return undefined
  const parts = line.trim().split(/\s+/).slice(1).map((token) => Number(token))
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined
  // Standard Linux /proc/stat: guest/guest_nice are already included in user/nice.
  const counted = parts.slice(0, 8)
  const total = counted.reduce((sum, item) => sum + item, 0)
  const idle = (parts[3] ?? 0) + (parts[4] ?? 0)
  return total > 0 ? { total, idle } : undefined
}

function parseMeminfo(lines: string[]): MemoryMetric | null {
  const values = new Map<string, number>()
  for (const line of lines) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i.exec(line.trim())
    if (match?.[1] && match[2]) {
      const kib = Number(match[2])
      if (Number.isSafeInteger(kib) && kib >= 0) values.set(match[1], kib * 1_024)
    }
  }
  const totalBytes = values.get('MemTotal')
  if (!totalBytes || totalBytes <= 0) return null
  const available = values.get('MemAvailable')
    ?? ((values.get('MemFree') ?? 0) + (values.get('Buffers') ?? 0) + (values.get('Cached') ?? 0))
  const usedBytes = Math.max(0, Math.min(totalBytes, totalBytes - available))
  const swapTotalBytes = values.get('SwapTotal') ?? 0
  const swapFree = values.get('SwapFree') ?? swapTotalBytes
  const swapUsedBytes = Math.max(0, Math.min(swapTotalBytes, swapTotalBytes - swapFree))
  return { usedBytes, totalBytes, swapUsedBytes, swapTotalBytes }
}

function parseDisks(lines: string[]): DiskMetric[] {
  const disks: DiskMetric[] = []
  const seenMounts = new Set<string>()
  const seenDevices = new Set<string>()
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Filesystem')) continue
    const match = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(line)
    const filesystem = match?.[1]
    const rawTotal = match?.[2]
    const rawUsed = match?.[3]
    const rawMount = match?.[6]
    if (!filesystem || !rawTotal || !rawUsed || !rawMount) continue
    const totalKib = Number(rawTotal)
    const usedKib = Number(rawUsed)
    const mount = sanitizeText(rawMount, 512)
    if (!mount || !mount.startsWith('/')) continue
    if (VIRTUAL_FS.has(filesystem) || filesystem.startsWith('map ')) continue
    if (mount !== '/' && SKIPPED_MOUNT_PREFIXES.some((prefix) => mount === prefix || mount.startsWith(`${prefix}/`))) continue
    if (!Number.isSafeInteger(totalKib) || totalKib <= 0 || !Number.isSafeInteger(usedKib) || usedKib < 0) continue
    if (seenMounts.has(mount) || (filesystem.startsWith('/dev/') && seenDevices.has(filesystem))) continue
    seenMounts.add(mount)
    if (filesystem.startsWith('/dev/')) seenDevices.add(filesystem)
    const totalBytes = totalKib * 1_024
    const usedBytes = Math.min(totalBytes, usedKib * 1_024)
    if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(usedBytes)) continue
    disks.push({ mount, usedBytes, totalBytes, percent: parsePercent((usedBytes / totalBytes) * 100) })
    if (disks.length >= MAX_REMOTE_DISKS) break
  }
  disks.sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : a.mount.localeCompare(b.mount)))
  return disks
}

function parseNetwork(lines: string[], sampledAt: number, previous?: NetworkSample): { metric: NetworkMetric | null; sample?: NetworkSample } {
  let rxBytes = 0
  let txBytes = 0
  let interfaces = 0
  for (const rawLine of lines) {
    const colon = rawLine.indexOf(':')
    if (colon === -1) continue
    const iface = rawLine.slice(0, colon).trim()
    if (!iface || iface === 'lo' || iface.startsWith('lo')) continue
    const fields = rawLine.slice(colon + 1).trim().split(/\s+/)
    if (fields.length < 9) continue
    const rx = Number(fields[0])
    const tx = Number(fields[8])
    if (!Number.isSafeInteger(rx) || rx < 0 || !Number.isSafeInteger(tx) || tx < 0) continue
    rxBytes += rx
    txBytes += tx
    interfaces += 1
  }
  if (interfaces === 0 || !Number.isSafeInteger(rxBytes) || !Number.isSafeInteger(txBytes)) return { metric: null }
  const sample: NetworkSample = { rxBytes, txBytes, sampledAt }
  let rxRate: number | null = null
  let txRate: number | null = null
  if (previous && sampledAt > previous.sampledAt && rxBytes >= previous.rxBytes && txBytes >= previous.txBytes) {
    const seconds = (sampledAt - previous.sampledAt) / 1_000
    if (seconds >= 0.1) {
      rxRate = Math.round((rxBytes - previous.rxBytes) / seconds)
      txRate = Math.round((txBytes - previous.txBytes) / seconds)
    }
  }
  return { metric: { rxBytes, txBytes, rxRate, txRate, interfaces }, sample }
}

export function parseMetricsOutput(output: string, sampledAt: number, previous?: MetricsSampleState): { metrics: RemoteMetrics; sample: MetricsSampleState } {
  const sections = parseSections(output)
  const unameLines = sections.get('UNAME') ?? []
  const firstUname = unameLines[0]
  const tabLine = unameLines.length === 1 && firstUname?.includes('\t') ? firstUname.split('\t') : unameLines
  const [rawOs, rawKernel, rawArch, rawHost] = [tabLine[0] ?? '', tabLine[1] ?? '', tabLine[2] ?? '', tabLine[3] ?? '']
  const os = rawOs ? sanitizeText(rawOs, 128) : null
  const kernel = rawKernel ? sanitizeText(rawArch ? `${rawKernel} (${rawArch})` : rawKernel, 128) : null
  const hostname = rawHost ? sanitizeText(rawHost, 253) : null
  const linux = os?.toLowerCase() === 'linux'

  const uptimeToken = (sections.get('UPTIME') ?? []).join(' ').trim().split(/\s+/)[0]
  const parsedUptime = uptimeToken ? Number(uptimeToken) : Number.NaN
  const uptimeSeconds = Number.isFinite(parsedUptime) && parsedUptime >= 0 ? Math.floor(parsedUptime) : null

  const [load1, load5, load15] = (sections.get('LOADAVG') ?? []).join(' ').trim().split(/\s+/).slice(0, 3).map((token) => Number(token))
  const loadAverage: [number, number, number] | null = load1 !== undefined && load5 !== undefined && load15 !== undefined
    && [load1, load5, load15].every((n) => Number.isFinite(n) && n >= 0)
    ? [Math.round(load1 * 100) / 100, Math.round(load5 * 100) / 100, Math.round(load15 * 100) / 100]
    : null

  const cpuSample = parseCpuStat(sections.get('STAT') ?? [])
  let cpuPercent: number | null = null
  if (cpuSample && previous?.cpu) {
    const totalDelta = cpuSample.total - previous.cpu.total
    const idleDelta = cpuSample.idle - previous.cpu.idle
    if (totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta) {
      cpuPercent = parsePercent(((totalDelta - idleDelta) / totalDelta) * 100)
    }
  }

  const memory = parseMeminfo(sections.get('MEMINFO') ?? [])
  const disks = parseDisks(sections.get('DF') ?? [])
  const networkResult = parseNetwork(sections.get('NET') ?? [], sampledAt, previous?.network)

  const sample: MetricsSampleState = {
    ...(cpuSample ? { cpu: cpuSample } : {}),
    ...(networkResult.sample ? { network: networkResult.sample } : {}),
  }

  return {
    metrics: {
      sampledAt,
      os,
      kernel,
      hostname,
      linux,
      uptimeSeconds,
      loadAverage,
      cpuPercent,
      memory,
      disks,
      network: networkResult.metric,
    },
    sample,
  }
}

export function parseProcessOutput(output: string, sampledAt: number): RemoteProcessList {
  const lines = output.split(/\r?\n/)
  const firstNonEmpty = lines.findIndex((line) => line.trim().length > 0)
  if (firstNonEmpty === -1) return { sampledAt, total: 0, truncated: false, processes: [] }
  const mode = (lines[firstNonEmpty] ?? '').trim()
  const compact = mode === 'COMPACT'
  const start = mode === 'EXTENDED' || compact ? firstNonEmpty + 1 : firstNonEmpty
  const parsed: RemoteProcess[] = []
  const seen = new Set<number>()

  for (let i = start; i < lines.length; i++) {
    const rawLine = (lines[i] ?? '').trim()
    if (!rawLine) continue
    if (compact) {
      const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(rawLine)
      const [, rawPid, rawPpid, rawUser, rawStat, rawCommand] = match ?? []
      if (!rawPid || !rawPpid || !rawUser || !rawStat || !rawCommand) continue
      const pid = Number(rawPid)
      const ppid = Number(rawPpid)
      if (!validPid(pid) || !nonNegativeInt(ppid) || ppid > MAX_PID || seen.has(pid)) continue
      seen.add(pid)
      parsed.push({
        pid,
        ppid,
        user: sanitizeText(rawUser, 64) || 'unknown',
        cpuPercent: null,
        memoryPercent: null,
        rssBytes: null,
        stat: sanitizeText(rawStat, 32),
        elapsed: '',
        command: sanitizeText(rawCommand, MAX_COMMAND_LENGTH) || '—',
      })
      continue
    }
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+([0-9.]+)\s+([0-9.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(rawLine)
    const [, rawPid, rawPpid, rawUser, rawCpu, rawMem, rawRss, rawStat, rawElapsed, rawCommand] = match ?? []
    if (!rawPid || !rawPpid || !rawUser || !rawCpu || !rawMem || !rawRss || !rawStat || !rawElapsed || !rawCommand) continue
    const pid = Number(rawPid)
    const ppid = Number(rawPpid)
    const cpu = Number(rawCpu)
    const mem = Number(rawMem)
    const rssKib = Number(rawRss)
    if (!validPid(pid) || !nonNegativeInt(ppid) || ppid > MAX_PID || seen.has(pid)) continue
    if (!Number.isFinite(cpu) || cpu < 0 || !Number.isFinite(mem) || mem < 0 || !Number.isSafeInteger(rssKib) || rssKib < 0) continue
    seen.add(pid)
    const rssBytes = rssKib * 1_024
    parsed.push({
      pid,
      ppid,
      user: sanitizeText(rawUser, 64) || 'unknown',
      cpuPercent: Math.round(cpu * 10) / 10,
      memoryPercent: Math.round(mem * 10) / 10,
      rssBytes: Number.isSafeInteger(rssBytes) ? rssBytes : null,
      stat: sanitizeText(rawStat, 32),
      elapsed: sanitizeText(rawElapsed, 64),
      command: sanitizeText(rawCommand, MAX_COMMAND_LENGTH) || '—',
    })
  }

  parsed.sort((a, b) => (b.cpuPercent ?? -1) - (a.cpuPercent ?? -1) || (b.rssBytes ?? -1) - (a.rssBytes ?? -1) || a.pid - b.pid)
  const truncated = parsed.length > MAX_REMOTE_PROCESSES
  return {
    sampledAt,
    total: parsed.length,
    truncated,
    processes: truncated ? parsed.slice(0, MAX_REMOTE_PROCESSES) : parsed,
  }
}

export function formatRate(bytesPerSecond: number | null): string {
  if (bytesPerSecond === null || !Number.isSafeInteger(bytesPerSecond) || bytesPerSecond < 0) return '—'
  return `${formatFileSize(bytesPerSecond)}/s`
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—'
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`
  return `${minutes} 分钟`
}
