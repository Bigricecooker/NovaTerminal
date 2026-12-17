import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { formatFileSize, parseCwdProbeOutput, remoteHost, remoteName, remotePath, sftpEvent, sftpRequest, sshWorkingDirectory } from '../src/shared/sftp.ts'
import { validateClientMessage, validateServerMessage } from '../src/shared/terminal-protocol.ts'
import { sessionHarness, wait } from './helpers/session-client.ts'
import { sftpFixture } from './helpers/sftp-fixture.ts'

test('SSH directory reports decode bounded absolute paths on the current host', () => {
  const host = 'server.example'
  assert.equal(sshWorkingDirectory('file://SERVER.example/home/%E4%B8%AD%E6%96%87%20%23%25', host), '/home/中文 #%')
  assert.equal(sshWorkingDirectory('file:///linked/../dir', host), '/linked/../dir')
  assert.equal(sshWorkingDirectory('file://[::1]/', '::1'), '/')
  assert.equal(sshWorkingDirectory('file://ubuntu-prod/var/log', '192.168.1.50', 'ubuntu-prod.internal'), '/var/log')
  assert.equal(sshWorkingDirectory('file://UBUNTU-PROD.internal/var/log', '192.168.1.50', 'ubuntu-prod.internal'), '/var/log')
  assert.equal(sshWorkingDirectory('file://other-host/var/log', '192.168.1.50', 'ubuntu-prod.internal'), null)
  assert.equal(sshWorkingDirectory('file://192/var/log', '10.0.0.1', '192.168.1.50'), null)
  for (const report of ['https://server.example/path', 'file://other.example/path', 'file://user@server.example/path',
    'file://server.example:22/path', 'file://server.example', 'file:relative', 'file:///a?x', 'file:///a#x',
    'file:///bad%ZZ', 'file:///bad%00', 'file:///bad%0A', 'file:///bad\tpath', 'file:///bad\\path',
    'file:///' + 'x'.repeat(4096), 'file:///' + '%61'.repeat(14_000)]) {
    assert.equal(sshWorkingDirectory(report, host), null)
  }
})

test('CWD probe output and protocol messages validate bounded hosts and absolute paths', () => {
  assert.deepEqual(parseCwdProbeOutput('ubuntu-prod.local\n/var/log'), { host: 'ubuntu-prod.local', path: '/var/log' })
  assert.deepEqual(parseCwdProbeOutput('ubuntu-prod\r\n/home/中文 dir \r\n'), { host: 'ubuntu-prod', path: '/home/中文 dir ' })
  assert.deepEqual(parseCwdProbeOutput('\n/tmp'), { path: '/tmp' })
  assert.deepEqual(parseCwdProbeOutput('ubuntu-prod\n'), { host: 'ubuntu-prod' })
  assert.deepEqual(parseCwdProbeOutput('ubuntu-prod\nrelative/path'), { host: 'ubuntu-prod' })
  assert.equal(parseCwdProbeOutput(''), null)
  assert.equal(parseCwdProbeOutput('\nrelative'), null)
  assert.equal(parseCwdProbeOutput('x'.repeat(8_193)), null)
  assert.equal(remoteHost('bad host'), false)
  assert.equal(remoteHost('bad/host'), false)
  assert.deepEqual(validateClientMessage({ type: 'probe-cwd' }), { type: 'probe-cwd' })
  assert.deepEqual(validateServerMessage({ type: 'cwd', host: 'ubuntu', path: '/tmp' }), { type: 'cwd', host: 'ubuntu', path: '/tmp' })
  assert.equal(validateServerMessage({ type: 'cwd' }), null)
  assert.equal(validateServerMessage({ type: 'cwd', path: 'relative' }), null)
  assert.equal(validateServerMessage({ type: 'cwd', host: 'bad/host' }), null)
  assert.equal(formatFileSize(0), '0 B')
  assert.equal(formatFileSize(17), '17 B')
  assert.equal(formatFileSize(1_024), '1.0 KiB')
  assert.equal(formatFileSize(300_016), '293 KiB')
  assert.equal(formatFileSize(1_572_864), '1.5 MiB')
  assert.equal(formatFileSize(-1), '0 B')
})

test('SFTP validates bounded paths, names, requests, listings and progress', () => {
  assert.ok(remotePath('/home/中文'))
  for (const path of ['', '/a\0b', '/a\nb', 'x'.repeat(4097), null]) assert.equal(remotePath(path), false)
  for (const name of ['..', '.', '../file', 'a\\b', '/absolute', 'x'.repeat(256)]) assert.equal(remoteName(name), false)
  const request = { type: 'sftp', requestId: randomUUID(), operation: 'list', path: '.' }
  assert.ok(sftpRequest(request))
  assert.equal(sftpRequest({ ...request, operation: 'exec' }), false)
  assert.equal(sftpRequest({ ...request, operation: 'download' }), false)
  assert.equal(sftpRequest({ ...request, localPath: '/secret' }), false)
  assert.ok(sftpEvent({ type: 'sftp-result', requestId: request.requestId, result: { kind: 'directory', path: '/', entries: [] } }))
  assert.equal(sftpEvent({ type: 'sftp-progress', requestId: request.requestId, transferred: 2, total: 1 }), false)
  assert.equal(sftpEvent({ type: 'sftp-result', requestId: request.requestId, result: { kind: 'directory', path: '/', entries: [{ name: '../escape', kind: 'file', size: 0 }] } }), false)
})

test('real SFTP shares SSH trust, streams files, protects existing targets, cancels and leaves the shell alive', { timeout: 45_000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'nova-sftp-test-'))
  const remote = await sftpFixture()
  const harness = sessionHarness(t, join(temporary, 'known-hosts'))
  t.after(async () => { await remote.close(); await rm(temporary, { recursive: true, force: true }) })
  const client = harness.connect()
  client.send({ type: 'start', cols: 80, rows: 24, ssh: { host: '127.0.0.1', port: remote.port, username: 'test', auth: { method: 'password', password: 'temporary' } } })
  assert.throws(() => client.sftp({ operation: 'list', path: '.' }), /已连接/)
  await wait(() => client.messages.some((event) => event.type === 'host-key'))
  const key = client.messages.find((event) => event.type === 'host-key')
  assert.ok(key?.type === 'host-key')
  assert.equal(remote.authCount(), 0)
  client.send({ type: 'host-key-response', fingerprint: key.fingerprint, accept: true })
  await wait(() => client.messages.some((event) => event.type === 'ready'))
  const list = await client.sftp({ operation: 'list', path: '.' })
  assert.equal(list.kind, 'directory')
  assert.ok(list.kind === 'directory' && list.path === '/home/test' && list.entries[0]?.kind === 'directory')
  const content = Buffer.concat([Buffer.from('中文🚀\0'), Buffer.alloc(600_000, 171)])
  const source = join(temporary, '上传.bin'), destination = join(temporary, 'download.bin')
  await writeFile(source, content)
  assert.equal((await client.sftp({ operation: 'upload', path: '/home/test', localPath: source })).kind, 'file')
  assert.deepEqual(remote.files.get('/home/test/上传.bin'), content)
  await client.sftp({ operation: 'download', path: '/home/test/上传.bin', localPath: destination })
  assert.deepEqual(await readFile(destination), content)
  const changed = join(temporary, 'changed.bin')
  remote.overrideNextFileStat({ mode: 0o40600 })
  await assert.rejects(client.sftp({ operation: 'download', path: '/home/test/上传.bin', localPath: changed }), /普通文件/)
  remote.overrideNextFileStat({ size: content.length + 1 })
  await assert.rejects(client.sftp({ operation: 'download', path: '/home/test/上传.bin', localPath: changed }), /大小已变化/)
  assert.ok(!(await readdir(temporary)).includes('changed.bin'))
  assert.ok(client.progress().some((event) => event.transferred === content.length && event.total === content.length))
  const beforeConflict = client.progress().length
  await assert.rejects(client.sftp({ operation: 'upload', path: '/home/test', localPath: source }), /远端目标文件已存在/)
  await assert.rejects(client.sftp({ operation: 'download', path: '/home/test/hello.txt', localPath: destination }), /本地目标文件已存在/)
  assert.equal(client.progress().length, beforeConflict)
  assert.deepEqual(await readFile(destination), content)
  assert.deepEqual(remote.files.get('/home/test/上传.bin'), content)
  assert.ok([...remote.files.keys()].every((name) => !name.endsWith('.part')))
  assert.ok((await readdir(temporary)).every((name) => !name.endsWith('.part')))
  const emptySource = join(temporary, 'empty.bin'), emptyDownload = join(temporary, 'empty-download.bin')
  await writeFile(emptySource, Buffer.alloc(0))
  await client.sftp({ operation: 'upload', path: '/home/test', localPath: emptySource })
  await client.sftp({ operation: 'download', path: '/home/test/empty.bin', localPath: emptyDownload })
  assert.equal((await readFile(emptyDownload)).length, 0)
  remote.slow(true)
  const before = client.progress().length
  const raced = join(temporary, 'raced.bin')
  const race = assert.rejects(client.sftp({ operation: 'download', path: '/home/test/上传.bin', localPath: raced }), /本地目标文件已存在/)
  await wait(() => client.progress().slice(before).some((event) => event.transferred > 0))
  await writeFile(raced, 'winner', { flag: 'wx' })
  await race
  assert.equal(await readFile(raced, 'utf8'), 'winner')
  const beforeCancel = client.progress().length
  const cancelled = client.sftp({ operation: 'download', path: '/home/test/上传.bin', localPath: join(temporary, 'cancel.bin') })
  const rejected = assert.rejects(cancelled, /取消/)
  assert.equal((await client.sftp({ operation: 'list', path: '.' })).kind, 'directory')
  await wait(() => client.progress().slice(beforeCancel).some((event) => event.transferred > 0))
  client.send({ type: 'input', data: 'SFTP_SHELL_ALIVE' })
  await wait(() => client.output().includes('SFTP_SHELL_ALIVE'))
  let releaseClose = () => {}
  remote.holdNextFileClose(new Promise<void>((resolve) => { releaseClose = resolve }))
  try {
    client.cancelSftp()
    assert.equal(await Promise.race([rejected.then(() => true), delay(4_000, false, { ref: false })]), true)
    assert.equal((await client.sftp({ operation: 'list', path: '.' })).kind, 'directory')
  } finally { releaseClose() }
  assert.ok(!(await readdir(temporary)).includes('cancel.bin'))
  assert.ok((await readdir(temporary)).every((name) => !name.endsWith('.part')))
  const uploadCancelledSource = join(temporary, 'cancel-upload.bin')
  await writeFile(uploadCancelledSource, content)
  const uploadProgress = client.progress().length
  const cancelledUpload = assert.rejects(client.sftp({ operation: 'upload', path: '/home/test', localPath: uploadCancelledSource }), /取消/)
  await wait(() => client.progress().slice(uploadProgress).some((event) => event.transferred > 0))
  client.cancelSftp(); await cancelledUpload
  assert.equal(remote.files.has('/home/test/cancel-upload.bin'), false)
  assert.ok([...remote.files.keys()].every((name) => !name.endsWith('.part')))
  remote.slow(false)
  remote.names(['../escape', 'bad\nname'])
  const filtered = await client.sftp({ operation: 'list', path: '.' })
  assert.ok(filtered.kind === 'directory' && filtered.entries.every((entry) => remoteName(entry.name)))
  remote.names(Array.from({ length: 1001 }, (_, i) => `file-${i}`))
  await assert.rejects(client.sftp({ operation: 'list', path: '.' }), /1000/)
  remote.names([]); remote.supported(false)
  await assert.rejects(client.sftp({ operation: 'list', path: '.' }), /SFTP 操作失败/)
  client.send({ type: 'input', data: 'AFTER_SFTP_FAILURE' })
  await wait(() => client.output().includes('AFTER_SFTP_FAILURE'))
  assert.equal(remote.authCount(), 1, 'SFTP reuses the authenticated connection')
  remote.supported(true); remote.slow(true)
  const lastProgress = client.progress().length
  const interrupted = client.sftp({ operation: 'download', path: '/home/test/上传.bin', localPath: join(temporary, 'closed.bin') })
  const closed = assert.rejects(interrupted, /会话已关闭/)
  await wait(() => client.progress().slice(lastProgress).some((event) => event.transferred > 0))
  await client.close(); await closed
  assert.ok((await readdir(temporary)).every((name) => !name.endsWith('.part') && name !== 'closed.bin'))
})

test('SSH CWD probe uses an independent exec channel, coalesces requests and degrades when unsupported', { timeout: 25_000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'nova-cwd-probe-'))
  const remote = await sftpFixture()
  const harness = sessionHarness(t, join(temporary, 'known-hosts'))
  t.after(async () => { await remote.close(); await rm(temporary, { recursive: true, force: true }) })

  // 1. Server rejects exec -> degrades silently without breaking the interactive shell.
  const rejectedClient = harness.connect()
  rejectedClient.send({ type: 'start', cols: 80, rows: 24, ssh: { host: '127.0.0.1', port: remote.port, username: 'test', auth: { method: 'password', password: 'temporary' } } })
  await wait(() => rejectedClient.messages.some((event) => event.type === 'host-key'))
  const key = rejectedClient.messages.find((event) => event.type === 'host-key')
  assert.ok(key?.type === 'host-key')
  rejectedClient.send({ type: 'host-key-response', fingerprint: key.fingerprint, accept: true })
  await wait(() => rejectedClient.messages.some((event) => event.type === 'ready'))
  rejectedClient.send({ type: 'probe-cwd' })
  rejectedClient.send({ type: 'input', data: 'PROBE_REJECTED_ALIVE' })
  await wait(() => rejectedClient.output().includes('PROBE_REJECTED_ALIVE'))
  assert.equal(rejectedClient.messages.some((event) => event.type === 'cwd'), false)
  await rejectedClient.close()

  // 2. Server supports exec -> returns host/cwd, coalesces concurrent probes and drops oversized output.
  let currentDir = '/home/test'
  let gate: Promise<void> | undefined
  let replyOverride: string | undefined
  remote.setExecHandler(async () => {
    const pending = gate; gate = undefined
    if (pending) await pending
    if (replyOverride !== undefined) { const out = replyOverride; replyOverride = undefined; return out }
    return `ubuntu-box.local\n${currentDir}`
  })
  const client = harness.connect()
  client.send({ type: 'start', cols: 80, rows: 24, ssh: { host: '127.0.0.1', port: remote.port, username: 'test', auth: { method: 'password', password: 'temporary' } } })
  await wait(() => client.messages.some((event) => event.type === 'ready'))
  const beforeShellOutput = client.output()
  client.send({ type: 'probe-cwd' })
  await wait(() => client.messages.some((event) => event.type === 'cwd' && event.path === '/home/test' && event.host === 'ubuntu-box.local'))
  assert.equal(client.output(), beforeShellOutput, 'CWD probe must never inject into the interactive shell')

  let releaseProbe = () => {}
  gate = new Promise<void>((resolve) => { releaseProbe = resolve })
  const beforeCoalesce = remote.execCount()
  client.send({ type: 'probe-cwd' })
  await wait(() => remote.execCount() === beforeCoalesce + 1)
  currentDir = '/home/test/empty'
  client.send({ type: 'probe-cwd' })
  client.send({ type: 'probe-cwd' })
  releaseProbe()
  await wait(() => client.messages.some((event) => event.type === 'cwd' && event.path === '/home/test/empty'))
  assert.equal(remote.execCount(), beforeCoalesce + 2, 'Concurrent probes should coalesce to at most one follow-up')

  replyOverride = 'ubuntu-box.local\n/' + 'a'.repeat(9_000)
  const beforeOverflow = client.messages.filter((event) => event.type === 'cwd').length
  client.send({ type: 'probe-cwd' })
  await wait(() => remote.execCount() === beforeCoalesce + 3)
  client.send({ type: 'input', data: 'AFTER_OVERFLOW_ALIVE' })
  await wait(() => client.output().includes('AFTER_OVERFLOW_ALIVE'))
  assert.equal(client.messages.filter((event) => event.type === 'cwd').length, beforeOverflow)
  await client.close()
})
