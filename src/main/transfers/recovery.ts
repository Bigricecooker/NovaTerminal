import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { atomicWrite } from '../settings-store.ts'
import { checkpoint, remoteName, remotePath, type Checkpoint } from '../../shared/sftp.ts'
import { record } from '../../shared/settings.ts'

export type Recovery = {
  alternate?: string; batchId?: string
  id: string; host: string; target: string; direction: 'upload' | 'download'
  localPath: string; path: string; checkpoint: Checkpoint; publishing: boolean
}

const maxBytes = 16 * 1024 * 1024
function valid(value: unknown): value is Recovery {
  return record(value) && typeof value.id === 'string' && /^[0-9a-f-]{36}$/.test(value.id)
    && (value.alternate === undefined || value.direction === 'upload' && remoteName(value.alternate))
    && (value.batchId === undefined || typeof value.batchId === 'string' && /^[a-f0-9-]{36}$/.test(value.batchId))
    && typeof value.target === 'string' && /^[a-f0-9]{64}$/.test(value.target) && remotePath(value.host)
    && (value.direction === 'upload' || value.direction === 'download') && typeof value.publishing === 'boolean'
    && remotePath(value.localPath) && isAbsolute(value.localPath) && remotePath(value.path) && value.path.startsWith('/')
    && checkpoint(value.checkpoint)
}
export function readRecovery(file: string): Recovery[] {
  try {
    if (statSync(file).size > maxBytes) throw new Error('记录过大')
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!record(data) || data.version !== 1 || !Array.isArray(data.jobs) || data.jobs.length > 1000 || !data.jobs.every(valid)) {
      throw new Error('恢复记录版本或格式不支持。')
    }
    return data.jobs
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}
export function writeRecovery(file: string, jobs: Recovery[]) {
  const text = JSON.stringify({ version: 1, jobs })
  if (Buffer.byteLength(text) > maxBytes || !jobs.every(valid)) throw new Error('无法保存恢复记录。')
  atomicWrite(file, text)
}
