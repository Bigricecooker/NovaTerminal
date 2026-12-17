import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createFileRouter } from '../src/main/transfers/router.ts'
import { createTransfers } from '../src/main/transfers/manager.ts'
import { safeComponent } from '../src/main/transfers/directory.ts'
import { DEFAULT_SETTINGS } from '../src/shared/settings.ts'
import { sftpRequest, type SftpResult } from '../src/shared/sftp.ts'

class Worker extends EventEmitter {
  messages: unknown[] = []
  postMessage(message: unknown) { this.messages.push(message) }
  kill() { this.emit('exit', 0); return true }
  result() {
    const message = this.messages.at(-1)
    assert.ok(sftpRequest(message))
    this.emit('message', { type: 'sftp-result', requestId: message.requestId, result: { kind: 'file', name: 'a' } })
  }
}

function router() {
  const primary = new Worker()
  const worker = new Worker()
  const files = createFileRouter('id', primary, { algorithm: 'ssh-ed25519', fingerprint: 'test' }, () => worker,
    () => ({ host: 'test', username: 'test', port: 22, auth: { method: 'password', password: 'fixture' } }), () => {}, () => {})
  primary.on('message', message => files.receive(primary, message))
  return { files, worker, primary }
}
const request = { operation: 'upload', path: '/test', localPath: join(tmpdir(), 'a'), mode: 'auto' } as const

test('file leases coalesce, cancel independently and ignore stale worker events', async () => {
  const { files, worker, primary } = router()
  const id = randomUUID()
  const cancelled = assert.rejects(files.request(request, id), /取消/)
  const current = files.request(request)
  assert.equal(worker.messages.length, 1)
  files.cancel(id)
  await cancelled
  worker.emit('message', { type: 'file-ready' })
  assert.equal(worker.messages.length, 2)
  assert.equal(files.backgroundAllowed(), true)
  worker.result()
  assert.equal((await current).kind, 'file')
  files.close()
  worker.emit('message', { type: 'file-ready' })
  assert.equal(primary.messages.length, 0)
})

test('only pre-auth timeout falls back once, authentication failures stay isolated', async () => {
  const { files, worker, primary } = router()
  const denied = assert.rejects(files.request(request), /认证失败/)
  worker.emit('message', { type: 'file-failed', error: '认证失败' })
  await denied
  assert.equal(primary.messages.length, 0)
  const retry = router()
  const first = retry.files.request(request)
  retry.worker.emit('message', { type: 'file-failed', error: '超时', reason: 'handshake-timeout' })
  retry.primary.result()
  await first
  const next = retry.files.request(request)
  retry.primary.result()
  await next
  assert.equal(retry.primary.messages.length, 2)
  assert.equal(retry.files.backgroundAllowed(), false)
  retry.files.close()
})

test('restoring a private checkpoint never schedules a write before matching and reauthorization', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nova-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'jobs.json')
  const token = randomUUID()
  let started = 0
  let allowed = false
  const create = () => createTransfers({
    sftpAvailable: () => 'fixture:22', target: () => 'f'.repeat(64), matching: () => 'new',
    cancelSftp: () => {}, pauseSftp: () => {},
    sftp: async (_owner, _id, operation): Promise<SftpResult> => {
      started++
      if (operation.resume) {
        assert.equal(operation.resume.token, token)
        return { kind: 'file', name: 'out' }
      }
      return { kind: 'paused', checkpoint: { token, source: 'a'.repeat(64), total: 10, offset: 4 } }
    },
  }, () => {}, () => DEFAULT_SETTINGS, () => file, async () => allowed)
  const original = create()
  const { taskId } = original.submit(1, 'old', 'download', '/out', join(dir, 'out'))
  await Promise.resolve()
  const restored = create()
  restored.restore(2)
  assert.equal(restored.list(1).tasks.length, 0)
  assert.equal(restored.list(2).tasks[0]?.state, 'interrupted')
  assert.ok(!JSON.stringify(restored.list(2)).includes(token))
  assert.ok(!JSON.stringify(restored.list(2)).includes(dir))
  await restored.action(2, taskId, 'resume')
  assert.equal(started, 1)
  allowed = true
  await restored.action(2, taskId, 'resume')
  await Promise.resolve()
  assert.equal(started, 2)
  assert.equal(restored.list(2).tasks[0]?.state, 'completed')
  await writeFile(file, '{"version":99}')
  const unknown = create()
  unknown.restore(3)
  unknown.clear(3)
  assert.equal(await readFile(file, 'utf8'), '{"version":99}')
})

test('directory batches reject traversal, drive names and invalid local components', () => {
  for (const value of ['.', '..', 'a/b', 'a\\b', 'C:', 'file.', 'CON', 'nul.txt', 'COM1', 'name ']) assert.equal(safeComponent(value), false)
  assert.ok(safeComponent('目录 文件.txt'))
})
