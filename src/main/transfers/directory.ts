import { lstat, mkdir, opendir, realpath } from 'node:fs/promises'
import { basename, join, posix } from 'node:path'
import { remoteName, remotePath, type SftpRequest, type SftpResult } from '../../shared/sftp.ts'

type Operation = (request: Omit<SftpRequest, 'type' | 'requestId'>) => Promise<SftpResult>
export function safeComponent(name: string) {
  return remoteName(name) && !/[<>:"|?*]|[. ]$/.test(name)
    && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)
}

export async function planDirectory(direction: 'upload' | 'download', selected: string, path: string, run: Operation, capacity: number) {
  const upload = direction === 'upload'
  const root = upload ? basename(selected) : posix.basename(path)
  if (!safeComponent(root) || !path.startsWith('/') || posix.normalize(path) !== path) throw new Error('目录名称或路径无效。')
  if (!(await lstat(selected)).isDirectory()) throw new Error('请选择普通目录。')
  const local = await realpath(selected)
  const queue = [{ local: upload ? local : join(local, root), remote: upload ? posix.join(path, root) : path, depth: 0 }]
  const files: { path: string; localPath: string }[] = []
  let skipped = 0
  let count = 0
  for (const dir of queue) {
    if (dir.depth > 32 || !remotePath(dir.remote) || !remotePath(dir.local)) throw new Error('目录过深或路径过长。')
    const names = new Set<string>()
    const add = (name: string, kind: 'file' | 'directory' | 'other') => {
      if (++count > 1000) throw new Error('目录批次超过 1000 项，请选择更小的目录。')
      if (kind === 'other' || !safeComponent(name)) { skipped++; return }
      const key = name.normalize('NFC').toLowerCase()
      if (names.has(key)) throw new Error('发现同名路径冲突，请检查文件名。')
      names.add(key)
      const localPath = join(dir.local, name)
      const remote = posix.join(dir.remote, name)
      if (kind === 'directory') queue.push({ local: localPath, remote, depth: dir.depth + 1 })
      else {
        if (files.length >= capacity) throw new Error('传输队列已满。')
        files.push({ path: upload ? dir.remote : remote, localPath })
      }
    }
    if (upload) {
      if (await realpath(dir.local) !== dir.local) throw new Error('本地目录已变化。')
      const entries = await opendir(dir.local)
      for await (const item of entries) add(item.name, item.isFile() ? 'file' : item.isDirectory() ? 'directory' : 'other')
    } else {
      const result = await run({ operation: 'list', path: dir.remote, strict: true })
      if (result.kind !== 'directory' || result.path !== dir.remote) throw new Error('远端目录已变化。')
      for (const entry of result.entries) add(entry.name, entry.kind)
    }
  }
  // Create a fresh tree only after scanning. Never merge into a pre-existing path.
  for (const dir of queue) {
    if (upload) await run({ operation: 'mkdir', path: dir.remote })
    else {
      if (await realpath(join(dir.local, '..')) !== join(dir.local, '..')) throw new Error('本地目录已变化。')
      await mkdir(dir.local, { mode: 0o700 })
    }
  }
  return { files, skipped }
}
