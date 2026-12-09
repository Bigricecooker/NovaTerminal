import { closeSync, constants, fstatSync, openSync, readSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { parseAssetDocument } from '../shared/assets.ts'
import { credentialId, parseLocalDirectory, parseSshEndpoint, parseSshOptions, type SshEndpoint, type SavedSshConnection, type SshOptions } from '../shared/terminal-protocol.ts'

export type CredentialProtector = { available: () => boolean; encrypt: (value: string) => Buffer; decrypt: (value: Buffer) => string }
const MAX_SIZE = 524_288
const UNAVAILABLE = '系统安全存储不可用，无法保存或使用 SSH 认证信息。请解锁系统密钥库后重试。'
const MISSING = '此连接的认证信息缺失、损坏或与端点不匹配，请编辑此连接并重新填写认证信息。'
const hasCode = (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code

export type StoredSshOptions = SshEndpoint & {
  auth: SshOptions['auth'] | { method: 'privateKeyFile'; keyPath: string; passphrase: string }
}

function parseStoredSshOptions(value: unknown): StoredSshOptions | null {
  const options = parseSshOptions(value)
  if (options) return options
  const endpoint = parseSshEndpoint(value)
  if (!endpoint || !value || typeof value !== 'object' || !('auth' in value)) return null
  const auth = value.auth
  if (!auth || typeof auth !== 'object' || !('method' in auth) || auth.method !== 'privateKeyFile'
    || !('keyPath' in auth) || !('passphrase' in auth) || typeof auth.passphrase !== 'string' || auth.passphrase.length > 4096) return null
  const keyPath = parseLocalDirectory(auth.keyPath)
  return keyPath && isAbsolute(keyPath) ? { ...endpoint, auth: { method: auth.method, keyPath, passphrase: auth.passphrase } } : null
}

class KeyFileError extends Error {}

export function readPrivateKeyFile(filePath: string): string {
  if (!parseLocalDirectory(filePath) || !isAbsolute(filePath)) throw new Error('私钥文件路径无效。')
  const limit = 65_536
  try {
    const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const info = fstatSync(fd)
      if (!info.isFile()) throw new KeyFileError('私钥文件须为普通文件。')
      if (!info.size) throw new KeyFileError('所选私钥文件为空。')
      if (info.size > limit) throw new KeyFileError('私钥文件超过 64 KiB 上限。')
      const buffer = Buffer.alloc(limit + 1)
      let size = 0
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, null)
        if (!count) break
        size += count
      }
      if (size > limit) throw new KeyFileError('私钥文件超过 64 KiB 上限。')
      const bytes = buffer.subarray(0, size)
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim() }
      catch { throw new KeyFileError('私钥文件须为 UTF-8 文本格式。') }
      if (bytes.includes(0)) throw new KeyFileError('私钥文件须为 UTF-8 文本格式。')
      if (!text) throw new KeyFileError('所选私钥文件为空。')
      if (/\.pub$/i.test(filePath) || /^(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-|sk-(?:ssh-ed25519|ecdsa-sha2-))/i.test(text))
        throw new KeyFileError('所选文件似乎是公钥，请选择对应的私钥文件。')
      if (!/^(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|PuTTY-User-Key-File-)/m.test(text))
        throw new KeyFileError('所选文件不是有效的 SSH 私钥文件。')
      return text
    } finally { closeSync(fd) }
  } catch (error) {
    if (error instanceof KeyFileError) throw error
  }
  throw new Error('无法读取所选私钥文件，请确认文件存在且有读取权限，或编辑连接重新选择。')
}

// The renderer can write and remove credentials, but cannot retrieve decrypted values.
export function createCredentialStore(directory: string, protector: CredentialProtector) {
  const file = (id: unknown) => { if (!credentialId(id)) throw new Error('无效的 SSH 连接引用。'); return join(directory, `asset-${id}.bin`) }
  const available = () => { if (!protector.available()) throw new Error(UNAVAILABLE) }
  return {
    recover(document: unknown): void {
      const assets = parseAssetDocument(document)
      if (!assets) throw new Error('资产配置无效，未清理认证信息。')
      const referenced = new Set(assets.filter((asset) => asset.kind === 'connection').map((asset) => asset.credentialId ?? asset.id))
      try {
        let names: string[]
        try { names = readdirSync(directory) }
        catch (error) { if (hasCode(error, 'ENOENT')) return; throw error }
        for (const name of names) {
          const record = /^asset-([a-zA-Z0-9_-]{1,64})\.bin$/.exec(name)
          const temporary = /^asset-[a-zA-Z0-9_-]{1,64}\.bin\.[a-f0-9-]{36}\.tmp$/.test(name)
          if (!(record?.[1] && !referenced.has(record[1])) && !temporary) continue
          const file = join(directory, name)
          const info = lstatSync(file)
          if (info.isFile() && !info.isSymbolicLink()) unlinkSync(file)
        }
      } catch { throw new Error('认证存储恢复失败，请检查本机存储权限后刷新。') }
    },
    save: (id: unknown, raw: unknown) => {
      const target = file(id)
      const options = parseStoredSshOptions(raw)
      if (!options) throw new Error('SSH 认证配置无效。')
      available()
      const temporary = `${target}.${randomUUID()}.tmp`
      let failed = false
      let published = false
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        // Reserve one record for replacing credentials without destroying the old record first.
        if (readdirSync(directory).filter((name) => name.endsWith('.bin')).length >= 501) throw new Error('Credential limit')
        const encrypted = protector.encrypt(JSON.stringify({ version: 1, options }))
        if (!encrypted.length || encrypted.length > MAX_SIZE) throw new Error('Invalid ciphertext size')
        writeFileSync(temporary, encrypted, { flag: 'wx', mode: 0o600 })
        // Never overwrite another asset's existing credential record.
        linkSync(temporary, target)
        published = true
      } catch { failed = true }
      try { unlinkSync(temporary) } catch (error) { if (!hasCode(error, 'ENOENT')) failed = true }
      if (failed) {
        if (published) { try { unlinkSync(target) } catch { /* Report failure without exposing paths or ciphertext. */ } }
        throw new Error('无法安全保存 SSH 认证信息，请检查系统密钥库和本机存储。')
      }
    },
    load: (reference: SavedSshConnection): SshOptions => {
      const target = file(reference.assetId)
      available()
      let options: StoredSshOptions | null
      try {
        const info = lstatSync(target)
        if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > MAX_SIZE) throw new Error('Invalid ciphertext')
        const document: unknown = JSON.parse(protector.decrypt(readFileSync(target)))
        if (typeof document !== 'object' || document === null || !('version' in document) || document.version !== 1 || !('options' in document)) throw new Error('Invalid record')
        options = parseStoredSshOptions(document.options)
        if (!options || options.host !== reference.host || options.port !== reference.port || options.username !== reference.username) throw new Error('Endpoint mismatch')
      } catch { throw new Error(MISSING) }
      const { auth, host, port, username } = options
      if (auth.method !== 'privateKeyFile') return { host, port, username, auth }
      return { host, port, username, auth: { method: 'privateKey', privateKey: readPrivateKeyFile(auth.keyPath), passphrase: auth.passphrase } }
    },
    remove: (raw: unknown) => {
      if (!Array.isArray(raw) || raw.length > 500 || !raw.every(credentialId)) throw new Error('无效的 SSH 连接引用。')
      let failed = false
      for (const id of new Set(raw)) {
        try { unlinkSync(file(id)) } catch (error) { if (!hasCode(error, 'ENOENT')) failed = true }
      }
      if (failed) throw new Error('无法删除 SSH 加密认证信息，请检查本机存储权限。')
    },
  }
}
