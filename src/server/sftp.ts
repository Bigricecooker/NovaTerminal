import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, link, lstat, unlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Client, SFTPWrapper, FileEntryWithStats } from 'ssh2'
import { MAX_DIRECTORY_ENTRIES, remoteName, remotePath, type SftpEntry, type SftpEvent, type SftpRequest, type SftpResult } from '../shared/sftp.ts'

// Only errors constructed here may cross the session boundary.
class SftpOperationError extends Error {}

const localConflict = '本地目标文件已存在，为避免覆盖已取消下载。'

function hasCode(error: unknown, code: string | number) {
  return error instanceof Error && 'code' in error && error.code === code
}

export function createSftpOperations(client: Client, send: (event: SftpEvent) => void) {
  let publishing = false
  let pause = false
  let active: { abort: AbortController; done: Promise<void> } | undefined
  const run = async (request: SftpRequest, abort: AbortController): Promise<SftpResult> => {
    const { signal } = abort
    let sftp: SFTPWrapper | undefined
    let temporary: string | undefined
    let remoteTemporary = false
    let idle: ReturnType<typeof setTimeout> | undefined
    const touch = () => { clearTimeout(idle); idle = setTimeout(() => abort.abort(new SftpOperationError('SFTP 操作超时，请检查网络后重试。')), 30_000) }
    const call = <T>(invoke: (callback: (error: Error | undefined | null, value: T) => void) => void): Promise<T> => new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const cancelled = () => { reject(signal.reason) }
      signal.addEventListener('abort', cancelled, { once: true })
      invoke((error, value) => {
        signal.removeEventListener('abort', cancelled)
        if (signal.aborted) { reject(signal.reason); return }
        touch()
        if (error) reject(error); else resolve(value)
      })
    })
    const finishTransfer = async (transfer: Promise<void>) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort = () => {}
      const deadline = new Promise<never>((_resolve, reject) => {
        // ssh2 destroys streams only after the peer acknowledges the file CLOSE.
        onAbort = () => { timer = setTimeout(() => reject(signal.reason), 1_000) }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      try { await Promise.race([transfer, deadline]) }
      finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
    }
    touch()
    try {
      sftp = await call<SFTPWrapper>((callback) => client.sftp((error, channel) => {
        if (signal.aborted) channel?.end()
        callback(error, channel)
      }))
      const channel = sftp
      channel.on('error', () => abort.abort(new SftpOperationError('SFTP 通道异常，请重试。')))
      channel.on('close', () => abort.abort(new SftpOperationError('SFTP 通道已关闭，请重试。')))
      if (request.operation === 'mkdir') {
        const path = request.path
        const parent = await call<string>(cb => channel.realpath(posix.dirname(path), cb))
        if (parent !== posix.dirname(path) || !remoteName(posix.basename(path))) throw new SftpOperationError('远端目录路径已变化。')
        await call<void>(cb => channel.mkdir(path, { mode: 0o700 }, cb))
        return { kind: 'directory', path, entries: [] }
      }
      if (request.operation === 'list' && request.strict) {
        const stat = await call<import('ssh2').Stats>(cb => channel.lstat(request.path, cb))
        if (!stat.isDirectory()) throw new SftpOperationError('仅支持普通目录。')
      }
      if (request.operation === 'list') {
        const path = await call<string>((callback) => channel.realpath(request.path, callback))
        if (!remotePath(path)) throw new SftpOperationError('远端目录路径无效。')
        const handle = await call<Buffer>((callback) => channel.opendir(path, callback))
        const entries: SftpEntry[] = []
        const names = new Set<string>()
        let count = 0
        try {
          for (;;) {
            const batch = await call<FileEntryWithStats[] | false>((callback) => channel.readdir(handle, (error, entries) => {
              if (error && 'code' in error && error.code === 1) callback(undefined, false)
              else callback(error, entries)
            }))
            if (batch === false) break
            if (!Array.isArray(batch)) throw new SftpOperationError('远端目录响应无效。')
            count += Math.max(1, batch.length)
            if (count > MAX_DIRECTORY_ENTRIES + 2) throw new SftpOperationError('目录超过 1000 项，请打开更小的子目录。')
            for (const item of batch) {
              if (!remoteName(item.filename) || names.has(item.filename)) continue
              names.add(item.filename)
              const size = item.attrs.size
              entries.push({ name: item.filename, kind: item.attrs.isDirectory() ? 'directory' : item.attrs.isFile() ? 'file' : 'other', size: Number.isSafeInteger(size) && size >= 0 ? size : 0 })
            }
            if (entries.length > MAX_DIRECTORY_ENTRIES) throw new SftpOperationError('目录超过 1000 项，请打开更小的子目录。')
          }
        } finally { await call<void>((callback) => channel.close(handle, callback)).catch(() => {}) }
        entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name))
        return { kind: 'directory', path, entries }
      }
      const localPath = request.localPath
      if (!localPath || !isAbsolute(localPath)) throw new SftpOperationError('本地文件路径无效。')
      if (request.strict && await realpath(dirname(localPath)) !== dirname(localPath)) throw new SftpOperationError('本地目录已变化。')
      const token = request.resume?.token ?? randomUUID()
      let offset = request.resume?.offset ?? 0
      let transferred = offset
      function publish() {
        publishing = true
        send({ type: 'sftp-progress', requestId: request.requestId, transferred, total, publishing: true })
      }
      const mismatch = () => new SftpOperationError('源文件或临时文件发生变化，已停止续传。')
      async function verify(file: import('node:fs/promises').FileHandle, handle: Buffer, source: string, length: number) {
        if (!request.resume) return
        if (request.recover && Number.isSafeInteger(length) && length >= 0 && length <= request.resume.total) {
          offset = length
          transferred = length
        }
        if (source !== request.resume.source || length !== offset) throw mismatch()
        const local = Buffer.alloc(32768)
        const remote = Buffer.alloc(32768)
        for (let at = 0; at < offset;) {
          const count = Math.min(local.length, offset - at)
          const read = await call<number>(cb => channel.read(handle, remote, 0, count, at, cb))
          if (!read || read > count || (await file.read(local, 0, read, at)).bytesRead !== read
            || !local.subarray(0, read).equals(remote.subarray(0, read))) throw mismatch()
          at += read
        }
      }
      function paused(source: string, length: number): SftpResult {
        if (length !== transferred) throw mismatch()
        temporary = undefined
        return { kind: 'paused', checkpoint: { token, source, offset: length, total } }
      }
      let lastProgress = 0
      const meter = (total: number, identity: string) => async function* (source: AsyncIterable<Buffer>) {
        send({ type: 'sftp-progress', requestId: request.requestId, transferred: offset, total, checkpoint: { token, source: identity, offset, total } })
        let deadline = performance.now()
        for await (const chunk of source) {
          signal.throwIfAborted()
          if (pause) return
          if (request.limit) {
            clearTimeout(idle)
            deadline = Math.max(performance.now(), deadline) + chunk.length * 1000 / (request.limit * 1024)
            await delay(Math.max(0, deadline - performance.now()), undefined, { signal })
          }
          transferred += chunk.length
          if (transferred > total) throw new SftpOperationError('源文件大小已变化，请重试。')
          touch()
          if (Date.now() - lastProgress >= 250) { lastProgress = Date.now(); send({ type: 'sftp-progress', requestId: request.requestId, transferred, total }) }
          yield chunk
        }
        if (!pause && transferred !== total) throw new SftpOperationError('源文件大小已变化，请重试。')
      }
      let total: number
      let name: string
      if (request.operation === 'upload') {
        name = request.alternate ?? basename(localPath)
        if (!remoteName(name)) throw new SftpOperationError('文件名不支持上传。')
        const directory = await call<string>((callback) => channel.realpath(request.path, callback))
        if (!remotePath(directory) || request.strict && directory !== request.path) throw new SftpOperationError('远端目录路径无效。')
        const destination = posix.join(directory, name)
        const exists = await call<boolean>((callback) => channel.lstat(destination, (error) => {
          if (!error) callback(null, true)
          else if (hasCode(error, 2)) callback(null, false)
          else callback(new SftpOperationError('无法检查远端目标文件，请检查权限及服务器状态。'), false)
        }))
        if (exists) throw new SftpOperationError('远端目标文件已存在，为避免覆盖已取消上传。')
        if (!(await lstat(localPath)).isFile()) throw new SftpOperationError('只支持上传普通文件。')
        const file = await open(localPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
        try {
          const info = await file.stat()
          if (!info.isFile() || !Number.isSafeInteger(info.size)) throw new SftpOperationError('只支持传输普通文件。')
          total = info.size
          const temp = posix.join(directory, `.novaterminal-${token}.part`)
          const source = createHash('sha256').update(JSON.stringify([destination, info.dev, info.ino, info.size, info.mtimeMs])).digest('hex')
          if (request.resume) {
            const partial = await call<import('ssh2').Stats>(cb => channel.lstat(temp, cb))
            if (!partial.isFile() || (!request.recover && partial.size !== offset)) throw mismatch()
          }
          const handle = await call<Buffer>((callback) => channel.open(temp, request.resume ? 'r+' : 'wx', 0o600, callback))
          if (request.resume) {
            const partial = await call<import('ssh2').Stats>(cb => channel.fstat(handle, cb))
            if (!partial.isFile()) throw mismatch()
            await verify(file, handle, source, partial.size)
          }
          temporary = temp; remoteTemporary = true
          if (request.discard) {
            await call<void>(cb => channel.close(handle, cb))
            throw new SftpOperationError('已取消文件操作。')
          }
          await finishTransfer(pipeline(file.createReadStream({ start: offset, highWaterMark: 65_536, autoClose: true }), meter(total, source), channel.createWriteStream(temp, { handle, start: offset, autoClose: true, highWaterMark: 65_536 }), { signal }))
          signal.throwIfAborted()
          const written = await call<import('ssh2').Stats>(cb => channel.lstat(temp, cb))
          if (!written.isFile() || written.size !== transferred) throw mismatch()
          if (pause && transferred < total) return paused(source, written.size)
          publish()
          // SFTP v3 RENAME refuses existing targets; do not use the overwriting POSIX extension.
          await call<void>((callback) => channel.rename(temp, destination, callback))
          temporary = undefined
        } finally { await file.close() }
      } else {
        name = posix.basename(request.path)
        if (!remoteName(name)) throw new SftpOperationError('远端文件名无效。')
        const existing = await lstat(localPath).catch((error: unknown) => {
          if (!hasCode(error, 'ENOENT')) throw error
        })
        if (existing) throw new SftpOperationError(localConflict)
        const listed = await call<import('ssh2').Stats>((callback) => channel.lstat(request.path, callback))
        if (!listed.isFile()) throw new SftpOperationError('只支持下载普通文件。')
        const handle = await call<Buffer>((callback) => channel.open(request.path, 'r', callback))
        // The operation's SFTP channel also releases the handle on preflight failure.
        const info = await call<import('ssh2').Stats>((callback) => channel.fstat(handle, callback))
        if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0) throw new SftpOperationError('只支持下载普通文件。')
        if (info.size !== listed.size) throw new SftpOperationError('源文件大小已变化，请重试。')
        total = info.size
        const temp = join(dirname(localPath), `.novaterminal-${token}.part`)
        if (request.resume && !(await lstat(temp)).isFile()) throw mismatch()
        const file = await open(temp, request.resume ? constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK : 'wx', 0o600)
        let source: string
        try {
          const partial = await file.stat()
          if (!partial.isFile() || partial.nlink !== 1) throw mismatch()
          source = createHash('sha256').update(JSON.stringify([request.path, localPath, info.size, info.mtime, partial.dev, partial.ino])).digest('hex')
          await verify(file, handle, source, partial.size)
          temporary = temp
          if (request.discard) throw new SftpOperationError('已取消文件操作。')
          await finishTransfer(pipeline(channel.createReadStream(request.path, { handle, start: offset, highWaterMark: 65_536 }), meter(total, source), file.createWriteStream({ start: offset, autoClose: true, highWaterMark: 65_536 }), { signal }))
        } finally { await file.close() }
        signal.throwIfAborted()
        const written = await lstat(temp)
        const currentSource = createHash('sha256').update(JSON.stringify([request.path, localPath, info.size, info.mtime, written.dev, written.ino])).digest('hex')
        if (!written.isFile() || written.size !== transferred || written.nlink !== 1 || source !== currentSource) {
          temporary = undefined
          throw mismatch()
        }
        if (pause && transferred < total) return paused(source, written.size)
        publish()
        await link(temp, localPath).catch((error: unknown) => {
          if (hasCode(error, 'EEXIST')) throw new SftpOperationError(localConflict)
          throw error
        })
      }
      send({ type: 'sftp-progress', requestId: request.requestId, transferred: total, total })
      return { kind: 'file', name }
    } finally {
      clearTimeout(idle)
      const interrupted = signal.aborted && signal.reason instanceof SftpOperationError
        && /会话已关闭|通道异常|通道已关闭|超时/.test(signal.reason.message)
      if (temporary && (!interrupted || !request.managed) && !(publishing && remoteTemporary && signal.aborted)) {
        if (remoteTemporary && sftp) {
          const channel = sftp, temp = temporary
          await Promise.race([new Promise<void>((resolve) => channel.unlink(temp, () => resolve())), new Promise<void>((resolve) => { const timer = setTimeout(resolve, 1_000); timer.unref() })])
        } else await unlink(temporary).catch(() => {})
      }
      sftp?.end()
    }
  }
  return {
    request: (request: SftpRequest) => {
      if (active) { send({ type: 'sftp-result', requestId: request.requestId, error: '该会话正在处理其他文件操作。' }); return }
      publishing = false
      pause = false
      const abort = new AbortController()
      const done = run(request, abort).then((result) => { send({ type: 'sftp-result', requestId: request.requestId, result }) }, (error: unknown) => {
        const reason: unknown = abort.signal.aborted ? abort.signal.reason : error
        const message = reason instanceof SftpOperationError ? reason.message : 'SFTP 操作失败，请检查权限、目标是否已存在及服务端支持。'
        send({ type: 'sftp-result', requestId: request.requestId, error: message.slice(0, 512) })
      }).finally(() => { active = undefined })
      active = { abort, done }
    },
    pause: () => { pause = true },
    cancel: () => { if (!publishing) active?.abort.abort(new SftpOperationError('已取消文件操作。')) },
    close: async () => { active?.abort.abort(new SftpOperationError('SSH 会话已关闭，文件操作已取消。')); await active?.done },
  }
}
