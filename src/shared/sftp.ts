export const SFTP_CHANNELS = { folder: 'sftp:folder', list: 'sftp:list', upload: 'sftp:upload', download: 'sftp:download', cancel: 'sftp:cancel', progress: 'sftp:progress' } as const
export const MAX_DIRECTORY_ENTRIES = 1_000
export type SftpEntry = { name: string; kind: 'directory' | 'file' | 'other'; size: number }
export type SftpResult = { kind: 'paused'; checkpoint: Checkpoint } | { kind: 'directory'; connection?: string; path: string; entries: SftpEntry[] } | { kind: 'file'; name: string }
export type Checkpoint = { token: string; source: string; offset: number; total: number }
export function checkpoint(value: unknown): value is Checkpoint {
  return record(value) && typeof value.token === 'string' && /^[a-f0-9-]{36}$/.test(value.token)
    && typeof value.source === 'string' && /^[0-9a-f]{64}$/.test(value.source)
    && size(value.offset) && size(value.total) && value.offset <= value.total
}
export type SftpProgress = { taskId?: string; id: string; transferred: number; total: number }
export type DesktopSftpApi = {
  folder: (id: string, direction: 'upload' | 'download', path: string) => Promise<{ count: number; skipped: number } | null>
  list: (id: string, path: string) => Promise<SftpResult>
  upload: (id: string, directory: string) => Promise<{ taskIds: string[] } | { taskId: string } | null>
  download: (id: string, path: string) => Promise<{ taskId: string } | null>
  cancel: (id: string) => Promise<void>
  onProgress: (listener: (event: SftpProgress) => void) => () => void
}
export type SftpRequest = { type: 'sftp'; discard?: boolean; alternate?: string; strict?: boolean; managed?: boolean; resume?: Checkpoint; recover?: boolean; limit?: number; mode?: 'auto' | 'shared' | 'dedicated'; requestId: string; operation: 'mkdir' | 'list' | 'upload' | 'download'; path: string; localPath?: string }
export type SftpEvent = { type: 'sftp-result'; requestId: string; result?: SftpResult; error?: string }
  | { type: 'sftp-progress'; checkpoint?: Checkpoint; publishing?: boolean; requestId: string; transferred: number; total: number }

export function remotePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4_096 && !/\p{Cc}/u.test(value)
}

export function remoteHost(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 253 && !/[\s/?#@\\]|\p{Cc}/u.test(value)
}

export function parseCwdProbeOutput(output: string): { path?: string; host?: string } | null {
  if (output.length > 8_192) return null
  const newline = output.indexOf('\n')
  const rawHost = (newline === -1 ? output : output.slice(0, newline)).replace(/\r$/, '').trim()
  const rawPath = newline === -1 ? '' : output.slice(newline + 1).replace(/\r?\n$/, '')
  const host = remoteHost(rawHost) ? rawHost : undefined
  const path = remotePath(rawPath) && rawPath.startsWith('/') ? rawPath : undefined
  if (!host && !path) return null
  return { ...(host ? { host } : {}), ...(path ? { path } : {}) }
}

export function sshWorkingDirectory(report: string, host: string, remoteHostname?: string | null): string | null {
  if (report.length > 40_000 || /\p{Cc}/u.test(report)) return null
  const uri = /^file:\/\/([^/]*)(\/[^?#\\]*)$/i.exec(report)
  if (!uri?.[2]) return null
  if (uri[1]) {
    const reported = uri[1].toLowerCase()
    const expectedHost = (host.includes(':') ? `[${host}]` : host).toLowerCase()
    const knownRemote = remoteHostname?.toLowerCase()
    const shortRemote = knownRemote && knownRemote.includes('.') && !/^[0-9.]+$/.test(knownRemote) && !knownRemote.includes(':')
      ? knownRemote.split('.')[0] : undefined
    if (reported !== expectedHost && reported !== knownRemote && (!shortRemote || reported !== shortRemote)) return null
  }
  try {
    // Let the server resolve path segments so symlink traversal keeps its meaning.
    const path = decodeURIComponent(uri[2])
    return remotePath(path) ? path : null
  } catch { return null }
}

export function formatFileSize(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return '0 B'
  if (bytes < 1_024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1_024
  let index = 0
  while (value >= 1_024 && index < units.length - 1) { value /= 1_024; index += 1 }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`
}

export function remoteName(value: unknown): value is string {
  return remotePath(value) && value.length <= 255 && value !== '.' && value !== '..' && !/[\\/]/.test(value)
}
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
export function sftpRequest(value: unknown): value is SftpRequest {
  return record(value) && value.type === 'sftp' && typeof value.requestId === 'string' && /^[a-f0-9-]{36}$/.test(value.requestId)
    && (value.alternate === undefined || remoteName(value.alternate))
    && (value.discard === undefined || value.discard === true && checkpoint(value.resume))
    && (value.strict === undefined || typeof value.strict === 'boolean')
    && (value.managed === undefined || typeof value.managed === 'boolean')
    && (value.recover === undefined || typeof value.recover === 'boolean')
    && (value.resume === undefined || checkpoint(value.resume))
    && (value.limit === undefined || typeof value.limit === 'number' && Number.isInteger(value.limit) && value.limit >= 0 && value.limit <= 1048576)
    && (value.mode === undefined || value.mode === 'auto' || value.mode === 'shared' || value.mode === 'dedicated')
    && remotePath(value.path) && ((value.operation === 'list' || value.operation === 'mkdir') && value.localPath === undefined
      || (value.operation === 'upload' || value.operation === 'download') && remotePath(value.localPath))
}
function size(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
export function sftpEvent(value: unknown): value is SftpEvent {
  if (!record(value) || typeof value.requestId !== 'string') return false
  if (value.type === 'sftp-progress') return (value.checkpoint === undefined || checkpoint(value.checkpoint))
    && (value.publishing === undefined || typeof value.publishing === 'boolean') && size(value.transferred) && size(value.total) && value.transferred <= value.total
  if (value.type !== 'sftp-result') return false
  if (typeof value.error === 'string') return value.error.length <= 512 && value.result === undefined
  const result = value.result
  if (!record(result)) return false
  if (result.kind === 'paused') return checkpoint(result.checkpoint)
  if (result.kind === 'file') return remoteName(result.name)
  return result.kind === 'directory' && (result.connection === undefined || typeof result.connection === 'string' && result.connection.length <= 64) && remotePath(result.path) && Array.isArray(result.entries) && result.entries.length <= MAX_DIRECTORY_ENTRIES
    && result.entries.every((entry: unknown) => record(entry) && remoteName(entry.name) && size(entry.size)
      && (entry.kind === 'file' || entry.kind === 'directory' || entry.kind === 'other'))
}
