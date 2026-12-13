import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { APP_URL, DEV_URL, assetPath, desktopMessage, trustedFrame, windowAction } from '../src/main/security.ts'
import { createDesktopSessions, type SessionProcess } from '../src/main/sessions.ts'
import { publicErrorMessage, type DesktopEvent } from '../src/shared/desktop-api.ts'
import { parseSshCredentialInput } from '../src/shared/terminal-protocol.ts'
import { DEFAULT_SETTINGS } from '../src/shared/settings.ts'
import { terminalInputChunks } from '../src/shared/terminal-input.ts'

test('desktop IPC requires the owning main frame and exact document URL', () => {
  assert.ok(trustedFrame(10, 10, true, APP_URL, APP_URL))
  assert.ok(trustedFrame(10, 10, true, DEV_URL, DEV_URL))
  for (const [sender, main, url] of [[11, true, APP_URL], [10, false, APP_URL], [10, true, `${APP_URL}?other`], [10, true, 'https://example.invalid/']] as const) {
    assert.equal(trustedFrame(sender, 10, main, url, APP_URL), false)
  }
})

test('window IPC accepts only the three supported window actions', () => {
  for (const action of ['minimize', 'toggle-maximize', 'close']) assert.equal(windowAction(action), action)
  for (const value of [null, 'exec', {}, ['close'], { action: 'close' }, 'close;exec', 'setBounds']) {
    assert.equal(windowAction(value), null)
  }
})

test('desktop resource protocol rejects foreign hosts and escaped asset paths', () => {
  const root = resolve('dist')
  assert.equal(assetPath(root, APP_URL), resolve(root, 'index.html'))
  assert.equal(assetPath(root, 'app://novaterminal/assets/app.js'), resolve(root, 'assets/app.js'))
  for (const url of ['file:///etc/passwd', 'app://other/index.html', 'app://novaterminal/%2e%2e%2fsecret', 'app://novaterminal/%5csecret', 'app://novaterminal/index.html?other', 'app://user@novaterminal/index.html']) {
    assert.equal(assetPath(root, url), null)
  }
  assert.equal(desktopMessage({ type: 'clear' }), null)
  assert.equal(desktopMessage('{bad'), null)
  assert.equal(desktopMessage('x'.repeat(262_145)), null)
  assert.equal(desktopMessage('{"type":"exec","command":"anything"}'), null)
})

class FakeProcess extends EventEmitter implements SessionProcess {
  sent: unknown[] = []
  acceptInput = true
  postMessage(message: unknown) {
    this.sent.push(message)
    if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'input-batch' && 'requestId' in message) {
      this.emit('message', { type: 'input-result', requestId: message.requestId, accepted: this.acceptInput })
    }
  }
  kill() { this.emit('exit', 0); return true }
}

test('SFTP requires ready SSH ownership, bounds one operation, and rejects pending work on close', async () => {
  const worker = new FakeProcess()
  const sessions = createDesktopSessions(() => worker, () => {})
  const id = sessions.open(1)
  try {
    sessions.send(1, id, JSON.stringify({ type: 'start', cols: 80, rows: 24, ssh: { host: 'host.invalid', port: 22, username: 'user', auth: { method: 'password', password: 'test' } } }))
    assert.throws(() => sessions.sftp(1, id, { operation: 'list', path: '.' }), /已连接/)
    worker.emit('message', { type: 'ready', shell: 'ssh' })
    assert.throws(() => sessions.sftp(2, id, { operation: 'list', path: '.' }), /unavailable/)
    assert.throws(() => sessions.cancelSftp(2, id), /unavailable/)
    assert.throws(() => sessions.sftp(1, id, { operation: 'list', path: '\0' }), /参数无效/)
    const pending = sessions.sftp(1, id, { operation: 'list', path: '.' })
    const rejected = assert.rejects(pending, /会话已关闭/)
    assert.throws(() => sessions.sftp(1, id, { operation: 'list', path: '.' }), /其他文件操作/)
    sessions.close(1, id); worker.kill()
    await rejected
  } finally { sessions.dispose(); worker.kill() }
})

test('main process applies current shell defaults and retains capacity during cleanup after lowering the limit', () => {
  const children: FakeProcess[] = []
  let preferences = { ...DEFAULT_SETTINGS, maxSessions: 2, directory: 'C:\\default' }
  const sessions = createDesktopSessions(() => { const child = new FakeProcess(); children.push(child); return child }, () => {}, undefined, () => preferences)
  try {
    const first = sessions.open(1), second = sessions.open(1)
    sessions.send(1, first, JSON.stringify({ type: 'start', cols: 80, rows: 24, shell: 'bash' }))
    assert.deepEqual(children[0]?.sent[0], { type: 'start', cols: 80, rows: 24, shell: 'default', cwd: 'C:\\default' })
    preferences = { ...preferences, maxSessions: 1, shell: 'cmd' }
    sessions.send(1, second, JSON.stringify({ type: 'start', cols: 80, rows: 24, cwd: 'C:\\asset' }))
    assert.deepEqual(children[1]?.sent[0], { type: 'start', cols: 80, rows: 24, shell: 'cmd', cwd: 'C:\\asset' })
    assert.equal(sessions.count(), 2)
    assert.throws(() => sessions.open(1), /上限/)
    sessions.close(1, first); sessions.close(1, second)
    children[0]?.kill()
    assert.throws(() => sessions.open(1), /上限/)
    children[1]?.kill()
    assert.ok(sessions.open(1))
  } finally { sessions.dispose(); for (const child of children) child.kill() }
})

test('saved SSH credentials resolve after ownership checks and never return to the renderer', () => {
  let lookups = 0
  const children: FakeProcess[] = []
  const events: DesktopEvent[] = []
  const sessions = createDesktopSessions(() => { const child = new FakeProcess(); children.push(child); return child }, (_owner, event) => events.push(event), (reference) => {
    lookups++
    if (reference.assetId === 'missing') throw new Error('ENOENT: /secret/key')
    if (reference.assetId === 'deleted') throw new Error('无法读取所选私钥文件，请编辑连接重新选择。')
    return { host: reference.host, port: reference.port, username: reference.username, auth: { method: 'password', password: 'only-the-worker-receives-this' } }
  })
  const savedSsh = { assetId: 'saved', host: 'server.invalid', port: 22, username: 'operator' }
  const start = JSON.stringify({ type: 'start', cols: 80, rows: 24, savedSsh })
  try {
    const id = sessions.open(1)
    assert.throws(() => sessions.send(2, id, start), /unavailable/)
    assert.equal(lookups, 0)
    assert.ok(sessions.send(1, id, start))
    assert.equal(lookups, 1)
    assert.deepEqual(children[0]?.sent[0], { type: 'start', cols: 80, rows: 24, ssh: { host: savedSsh.host, port: 22, username: savedSsh.username, auth: { method: 'password', password: 'only-the-worker-receives-this' } } })
    const missing = sessions.open(1)
    assert.equal(sessions.send(1, missing, JSON.stringify({ type: 'start', cols: 80, rows: 24, savedSsh: { ...savedSsh, assetId: 'missing' } })), false)
    assert.equal(children.length, 1)
    assert.ok(JSON.stringify(events).includes('无法读取此连接的系统安全存储认证信息'))
    assert.ok(!JSON.stringify(events).includes('/secret/key'))
    assert.equal(sessions.send(1, sessions.open(1), JSON.stringify({ type: 'start', cols: 80, rows: 24, savedSsh: { ...savedSsh, assetId: 'deleted' } })), false)
    assert.ok(JSON.stringify(events).includes('无法读取所选私钥文件，请编辑连接重新选择。'))
    assert.ok(!JSON.stringify(events).includes('only-the-worker-receives-this'))
  } finally { sessions.dispose(); for (const child of children) child.kill() }
})

test('desktop sessions enforce ownership, limits, acknowledgements and isolated cleanup', () => {
  const children: FakeProcess[] = []
  const events: { owner: number; event: DesktopEvent }[] = []
  const sessions = createDesktopSessions(() => { const child = new FakeProcess(); children.push(child); return child }, (owner, event) => events.push({ owner, event }))
  try {
    const id = sessions.open(1)
    const other = sessions.open(2)
    assert.throws(() => sessions.send(2, id, '{"type":"clear"}'), /unavailable/)
    assert.throws(() => sessions.close(2, id), /unavailable/)
    assert.ok(sessions.send(1, id, '{"type":"start","cols":80,"rows":24}'))
    children[0]?.emit('message', { type: 'ready', shell: 'test' })
    const sentBeforeProbe = children[0]?.sent.length ?? 0
    assert.ok(sessions.send(1, id, '{"type":"probe-cwd"}'))
    assert.equal(children[0]?.sent.length, sentBeforeProbe, 'Local PTY sessions must not forward SSH CWD probes')
    children[0]?.emit('message', { type: 'output', data: 'hello' })
    assert.ok(sessions.send(1, id, '{"type":"ack","count":5}'))
    assert.equal(sessions.send(1, id, '{"type":"ack","count":1}'), false)
    assert.equal(sessions.count(), 1)
    assert.equal(events.at(-1)?.owner, 1)
    sessions.open(2); sessions.open(2)
    assert.throws(() => sessions.open(2), /上限/)
    children[0]?.emit('exit', 0)
    const replacement = sessions.open(1)
    sessions.closeOwner(1)
    assert.ok(events.some(({ event }) => event.id === replacement && 'closed' in event))
    assert.ok(sessions.send(2, other, '{"type":"start","cols":80,"rows":24}'))
    sessions.closeOwner(2)
    assert.equal(sessions.count(), 0)
  } finally { sessions.dispose(); for (const child of children) child.kill() }
})

test('closing an unstarted desktop session releases capacity without spawning a process', () => {
  let spawned = 0
  const sessions = createDesktopSessions(() => { spawned++; return new FakeProcess() }, () => {})
  try {
    for (let index = 0; index < 12; index++) sessions.close(1, sessions.open(1))
    assert.equal(spawned, 0)
    assert.equal(sessions.count(), 0)
  } finally { sessions.dispose() }
})

test('desktop output overflow closes only its session and excessive input is refused', async () => {
  const children: FakeProcess[] = []
  const sessions = createDesktopSessions(() => { const child = new FakeProcess(); children.push(child); return child }, () => {})
  try {
    const flood = sessions.open(1)
    const survivor = sessions.open(2)
    const start = '{"type":"start","cols":80,"rows":24}'
    sessions.send(1, flood, start)
    sessions.send(2, survivor, start)
    for (let index = 0; index < 65; index++) children[0]?.emit('message', { type: 'output', data: 'x'.repeat(16_384) })
    assert.throws(() => sessions.send(1, flood, '{"type":"clear"}'), /unavailable/)
    assert.ok(sessions.send(2, survivor, '{"type":"clear"}'))
    children[1]?.emit('message', { type: 'ready', shell: 'test' })
    const input = JSON.stringify({ type: 'input', data: 'x'.repeat(16_384) })
    for (let index = 0; index < 8; index++) assert.ok(await sessions.send(2, survivor, input))
    assert.equal(sessions.send(2, survivor, input), false)
    assert.ok(sessions.send(2, survivor, '{"type":"clear"}'), 'Input limits must keep the session alive')
  } finally { sessions.dispose(); for (const child of children) child.kill() }
})

test('main sends the whole paste and refunds rate capacity if the worker refuses it', async (t) => {
  let time = 1_000
  t.mock.method(Date, 'now', () => time)
  const worker = new FakeProcess()
  const events: DesktopEvent[] = []
  const sessions = createDesktopSessions(() => worker, (_owner, event) => events.push(event))
  try {
    const id = sessions.open(1)
    sessions.send(1, id, '{"type":"start","cols":80,"rows":24}')
    worker.emit('message', { type: 'ready', shell: 'test' })
    events.length = 0
    const paste = '\x1b[200~' + 'x'.repeat(65_536) + '\x1b[201~'
    const batch = JSON.stringify(Array.from(terminalInputChunks(paste), (data) => ({ type: 'input', data })))
    assert.throws(() => sessions.send(2, id, batch), /unavailable/)
    worker.acceptInput = false
    assert.equal(await sessions.send(1, id, batch), false)
    worker.acceptInput = true
    assert.equal(await sessions.send(1, id, batch), true)
    assert.deepEqual(worker.sent.at(-1), { type: 'input-batch', requestId: 2, messages: JSON.parse(batch) })
    const first = [...worker.sent]
    assert.equal(sessions.send(1, id, batch), false)
    assert.deepEqual(worker.sent, first, 'A rejected paste must forward no chunks')
    assert.equal(sessions.count(), 1)
    assert.deepEqual(events, [])
    assert.ok(await sessions.send(1, id, '{"type":"input","data":"x"}'), 'Refusal must not consume rate capacity')
    time += 1_000
    assert.equal(await sessions.send(1, id, batch), true)
    assert.deepEqual(worker.sent.at(-1), { type: 'input-batch', requestId: 4, messages: JSON.parse(batch) })
  } finally { sessions.dispose(); worker.kill() }
})

test('public error filtering preserves localized SFTP, SSH and Shell messages while hiding internals', () => {
  const fallback = '操作失败。'
  for (const message of ['已取消文件操作。', 'SFTP 操作超时，请检查网络后重试。', 'SSH 会话已关闭，文件操作已取消。', 'Shell无效。']) {
    assert.equal(publicErrorMessage(new Error(`Error invoking remote method 'sftp:upload': Error: ${message}`), fallback), message)
  }
  for (const raw of [new Error('ENOENT: /secret/path'), new Error('SFTP error: /etc/passwd'), new Error('SSH handshake failed'), 'plain string', null]) {
    assert.equal(publicErrorMessage(raw, fallback), fallback)
  }
})

test('desktop input batches reject invalid tails and oversized or non-input messages', () => {
  const input = { type: 'input', data: 'safe' }
  for (const batch of [[], [input, { type: 'clear' }], [input, { type: 'input', data: '\u0100', binary: true }],
    [input, { type: 'input', data: 'x'.repeat(16_385) }], Array(6).fill(input),
    Array.from({ length: 5 }, () => ({ type: 'input', data: 'x'.repeat(16_384) })),
    Array.from({ length: 4 }, () => ({ type: 'input', data: '\x01'.repeat(16_384) })),
  ]) assert.equal(desktopMessage(JSON.stringify(batch)), null)
  assert.deepEqual(desktopMessage(JSON.stringify([input])), [input])
})

test('file credential input accepts only a selection token and bounded passphrase', () => {
  const endpoint = { host: 'server.invalid', port: 22, username: 'test' }
  const auth = { method: 'privateKeyFile', token: '00000000-0000-4000-8000-000000000000', passphrase: '' }
  assert.deepEqual(parseSshCredentialInput({ ...endpoint, auth }), { ...endpoint, auth })
  for (const change of [{ token: '../local' }, { token: '-'.repeat(36) }, { keyPath: '/local' }, { passphrase: 'x'.repeat(4097) }]) {
    assert.equal(parseSshCredentialInput({ ...endpoint, auth: { ...auth, ...change } }), null)
  }
  assert.equal(parseSshCredentialInput({ ...endpoint, auth, keyPath: '/local' }), null)
})
