import { isShell, type Shell } from './settings.ts'
import { remoteHost, remotePath } from './sftp.ts'
export const MAX_SESSIONS = 4
export const MAX_INPUT = 16_384
export const MAX_BUFFER = 1_048_576
export const HIGH_WATER = 131_072
export const LOW_WATER = 32_768
export const SSH_HANDSHAKE_TIMEOUT = 20_000
export const SSH_START_TIMEOUT = 120_000

export type SshOptions = {
  host: string; port: number; username: string
  auth: { method: 'password'; password: string } | { method: 'privateKey'; privateKey: string; passphrase: string }
}

export type SshEndpoint = Pick<SshOptions, 'host' | 'port' | 'username'>
export type SshCredentialInput = SshEndpoint & {
  auth: SshOptions['auth'] | { method: 'privateKeyFile'; token: string; passphrase: string }
}
export type SavedSshConnection = SshEndpoint & { assetId: string }

export function credentialId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}

export type ClientMessage =
  | { type: 'start'; cols: number; rows: number; ssh?: SshOptions; savedSsh?: SavedSshConnection; cwd?: string; shell?: Shell }
  | { type: 'host-key-response'; fingerprint: string; accept: boolean }
  | { type: 'input'; data: string; binary?: true }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ack'; count: number }
  | { type: 'clear' }
  | { type: 'probe-cwd' }

export type ServerMessage =
  | { type: 'ready'; shell: string }
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string }
  | { type: 'host-key'; host: string; port: number; fingerprint: string }
  | { type: 'cwd'; path?: string; host?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dimension(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 2 && value <= max
}

export function parseLocalDirectory(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 4096
    || Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    || !(/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\'))) return null
  return value
}

export function parseSshEndpoint(value: unknown): SshEndpoint | null {
  if (!isRecord(value) || typeof value.host !== 'string' || value.host.length > 253
    || !/^[a-zA-Z0-9:.][a-zA-Z0-9:._-]*$/.test(value.host)
    || (!dimension(value.port, 65_535) && value.port !== 1)
    || typeof value.username !== 'string' || value.username.length === 0 || value.username.length > 128
    || /\s/.test(value.username) || Array.from(value.username).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null
  return { host: value.host.toLowerCase(), port: value.port, username: value.username }
}

export function parseSshOptions(value: unknown): SshOptions | null {
  const base = parseSshEndpoint(value)
  if (!base || !isRecord(value) || !isRecord(value.auth)) return null
  if (value.auth.method === 'password' && typeof value.auth.password === 'string'
    && value.auth.password.length > 0 && value.auth.password.length <= 4096) {
    return { ...base, auth: { method: 'password', password: value.auth.password } }
  }
  if (value.auth.method === 'privateKey' && typeof value.auth.privateKey === 'string'
    && value.auth.privateKey.length > 0 && value.auth.privateKey.length <= 65_536
    && typeof value.auth.passphrase === 'string' && value.auth.passphrase.length <= 4096) {
    return { ...base, auth: { method: 'privateKey', privateKey: value.auth.privateKey, passphrase: value.auth.passphrase } }
  }
  return null
}

export function parseSshCredentialInput(value: unknown): SshCredentialInput | null {
  if (!isRecord(value) || !isRecord(value.auth) || 'keyPath' in value || 'keyPath' in value.auth) return null
  const { method, token, passphrase } = value.auth
  if (method !== 'privateKeyFile') return parseSshOptions(value)
  const endpoint = parseSshEndpoint(value)
  if (!endpoint || typeof token !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token)
    || typeof passphrase !== 'string' || passphrase.length > 4096) return null
  return { ...endpoint, auth: { method, token, passphrase } }
}

function fingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value)
}

export function validateClientMessage(value: unknown): ClientMessage | null {
  if (!isRecord(value)) return null
  switch (value.type) {
    case 'clear': return { type: 'clear' }
    case 'probe-cwd': return { type: 'probe-cwd' }
    case 'host-key-response':
      return fingerprint(value.fingerprint) && typeof value.accept === 'boolean'
        ? { type: 'host-key-response', fingerprint: value.fingerprint, accept: value.accept } : null
    case 'start': {
      if (!dimension(value.cols, 500) || !dimension(value.rows, 300)) return null
      if (value.savedSsh !== undefined) {
        const endpoint = parseSshEndpoint(value.savedSsh)
        if (value.ssh !== undefined || value.cwd !== undefined || value.shell !== undefined || !endpoint
          || !isRecord(value.savedSsh) || !credentialId(value.savedSsh.assetId)) return null
        return { type: 'start', cols: value.cols, rows: value.rows, savedSsh: { ...endpoint, assetId: value.savedSsh.assetId } }
      }
      if (value.ssh === undefined) {
        if (value.shell !== undefined && !isShell(value.shell)) return null
        const shell = isShell(value.shell) ? { shell: value.shell } : {}
        if (value.cwd === undefined) return { type: 'start', cols: value.cols, rows: value.rows, ...shell }
        const cwd = parseLocalDirectory(value.cwd)
        return cwd ? { type: 'start', cols: value.cols, rows: value.rows, cwd, ...shell } : null
      }
      if (value.cwd !== undefined || value.shell !== undefined) return null
      const ssh = parseSshOptions(value.ssh)
      return ssh ? { type: 'start', cols: value.cols, rows: value.rows, ssh } : null
    }
    case 'resize':
      return dimension(value.cols, 500) && dimension(value.rows, 300)
        ? { type: value.type, cols: value.cols, rows: value.rows } : null
    case 'input':
      if (typeof value.data !== 'string' || !value.data.length || value.data.length > MAX_INPUT
        || value.binary !== undefined && value.binary !== true
        || value.binary === true && Array.from(value.data).some((char) => char.charCodeAt(0) > 255)) return null
      return { type: 'input', data: value.data, ...(value.binary === true ? { binary: true } : {}) }
    case 'ack':
      return typeof value.count === 'number' && Number.isInteger(value.count) && value.count > 0 && value.count <= MAX_BUFFER
        ? { type: 'ack', count: value.count } : null
    default: return null
  }
}

export function validateServerMessage(value: unknown): ServerMessage | null {
  if (!isRecord(value)) return null
  switch (value.type) {
    case 'host-key':
      return typeof value.host === 'string' && value.host.length <= 253
        && typeof value.port === 'number' && Number.isInteger(value.port) && value.port >= 1 && value.port <= 65_535
        && fingerprint(value.fingerprint)
        ? { type: 'host-key', host: value.host, port: value.port, fingerprint: value.fingerprint } : null
    case 'ready':
      return typeof value.shell === 'string' ? { type: 'ready', shell: value.shell } : null
    case 'output':
      return typeof value.data === 'string' && value.data.length <= MAX_INPUT
        ? { type: 'output', data: value.data } : null
    case 'exit':
      return typeof value.code === 'number' && Number.isInteger(value.code)
        ? { type: 'exit', code: value.code } : null
    case 'error':
      return typeof value.message === 'string' ? { type: 'error', message: value.message } : null
    case 'cwd': {
      const path = value.path === undefined ? undefined : remotePath(value.path) && value.path.startsWith('/') ? value.path : null
      const host = value.host === undefined ? undefined : remoteHost(value.host) ? value.host : null
      if (path === null || host === null || (path === undefined && host === undefined)) return null
      return { type: 'cwd', ...(path !== undefined ? { path } : {}), ...(host !== undefined ? { host } : {}) }
    }
    default: return null
  }
}
