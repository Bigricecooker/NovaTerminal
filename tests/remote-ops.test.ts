import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createDesktopSessions, type SessionProcess } from '../src/main/sessions.ts'
import {
  MAX_PID,
  MAX_REMOTE_PROCESSES,
  METRICS_SECTION_PREFIX,
  formatDuration,
  formatRate,
  parseMetricsOutput,
  parseProcessOutput,
  remoteEvent,
  remoteRequest,
  validPid,
  validSignal,
} from '../src/shared/remote-ops.ts'
import { sessionHarness, wait } from './helpers/session-client.ts'
import { sftpFixture } from './helpers/sftp-fixture.ts'

function buildMetricsSnapshot(options: {
  os?: string
  kernel?: string
  arch?: string
  host?: string
  uptime?: string
  loadavg?: string
  cpuLine?: string
  meminfo?: string
  df?: string
  net?: string
}) {
  const p = METRICS_SECTION_PREFIX
  return [
    `${p}UNAME`,
    options.os ?? 'Linux',
    options.kernel ?? '6.8.0-45-generic',
    options.arch ?? 'x86_64',
    options.host ?? 'prod-node-1',
    `${p}UPTIME`,
    options.uptime ?? '93784.55 180000.12',
    `${p}LOADAVG`,
    options.loadavg ?? '0.42 0.35 0.28 1/320 4201',
    `${p}STAT`,
    options.cpuLine ?? 'cpu  1000 0 500 8500 0 0 0 0 0 0',
    `${p}MEMINFO`,
    options.meminfo ?? 'MemTotal:       16384000 kB\nMemFree:         2000000 kB\nMemAvailable:   12288000 kB\nSwapTotal:       2097152 kB\nSwapFree:        1048576 kB\n',
    `${p}DF`,
    options.df ?? [
      'Filesystem     1024-blocks      Used Available Capacity Mounted on',
      'tmpfs              1638400      1200   1637200       1% /run',
      '/dev/sda1        104857600  41943040  62914560      40% /',
      '/dev/sdb1        209715200 104857600 104857600      50% /mnt/data disk',
      'overlay          104857600  41943040  62914560      40% /var/lib/docker/overlay2',
    ].join('\n'),
    `${p}NET`,
    options.net ?? [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 1000000    1000    0    0    0     0          0         0  1000000    1000    0    0    0     0       0          0',
      '  eth0: 1048576    2000    0    0    0     0          0         0   524288    1500    0    0    0     0       0          0',
    ].join('\n'),
  ].join('\n')
}

test('metrics parser computes CPU and network deltas, filters virtual mounts, and degrades on non-Linux hosts', () => {
  const first = parseMetricsOutput(buildMetricsSnapshot({}), 10_000)
  assert.equal(first.metrics.linux, true)
  assert.equal(first.metrics.hostname, 'prod-node-1')
  assert.equal(first.metrics.os, 'Linux')
  assert.equal(first.metrics.kernel, '6.8.0-45-generic (x86_64)')
  assert.equal(first.metrics.uptimeSeconds, 93_784)
  assert.deepEqual(first.metrics.loadAverage, [0.42, 0.35, 0.28])
  assert.equal(first.metrics.cpuPercent, null)
  assert.deepEqual(first.metrics.memory, {
    totalBytes: 16_384_000 * 1_024,
    usedBytes: 4_096_000 * 1_024,
    swapTotalBytes: 2_097_152 * 1_024,
    swapUsedBytes: 1_048_576 * 1_024,
  })
  assert.deepEqual(first.metrics.disks.map((d) => d.mount), ['/', '/mnt/data disk'])
  assert.equal(first.metrics.disks[0]?.percent, 40)
  assert.equal(first.metrics.network?.interfaces, 1)
  assert.equal(first.metrics.network?.rxRate, null)

  // Second sample 2 seconds later: +300 active jiffies, +700 idle jiffies => 30% CPU; +20480 B RX, +10240 B TX.
  const second = parseMetricsOutput(buildMetricsSnapshot({
    cpuLine: 'cpu  1200 0 600 9200 0 0 0 0 0 0',
    net: [
      'Inter-|   Receive |  Transmit',
      ' face |bytes packets errs drop fifo frame compressed multicast|bytes packets',
      '    lo: 9999999 0 0 0 0 0 0 0 9999999 0',
      '  eth0: 1069056 2100 0 0 0 0 0 0 534528 1600 0 0 0 0 0 0',
    ].join('\n'),
  }), 12_000, first.sample)
  assert.equal(second.metrics.cpuPercent, 30)
  assert.equal(second.metrics.network?.rxRate, 10_240)
  assert.equal(second.metrics.network?.txRate, 5_120)

  const nonLinux = parseMetricsOutput(buildMetricsSnapshot({
    os: 'Darwin',
    host: 'mac-mini\x1b[31m',
    uptime: '',
    loadavg: '',
    cpuLine: '',
    meminfo: '',
    net: '',
  }), 15_000)
  assert.equal(nonLinux.metrics.linux, false)
  assert.equal(nonLinux.metrics.hostname, 'mac-mini [31m')
  assert.equal(nonLinux.metrics.cpuPercent, null)
  assert.equal(nonLinux.metrics.memory, null)
  assert.equal(nonLinux.metrics.network, null)
  assert.equal(nonLinux.metrics.disks.length, 2)

  assert.equal(formatRate(null), '—')
  assert.equal(formatRate(2_048), '2.0 KiB/s')
  assert.equal(formatDuration(93_784), '1 天 2 小时')
  assert.equal(formatDuration(3_900), '1 小时 5 分钟')
  assert.equal(formatDuration(180), '3 分钟')
})

test('process parser handles extended, compact BusyBox, truncation, and control character sanitization', () => {
  const extended = parseProcessOutput([
    'EXTENDED',
    '  1   0 root     0.0  0.1  12000 Ss   5-01:02:03 /sbin/init',
    '4200 100 app     42.5  3.2 262144 Rl   00:15:20 /usr/bin/node\x1b[2J server.js --port 8080',
    '4201 100 app     10.0  1.0  65536 S    00:02:00 /usr/bin/python3 worker.py',
  ].join('\n'), 1_000)
  assert.equal(extended.total, 3)
  assert.equal(extended.truncated, false)
  assert.equal(extended.processes[0]?.pid, 4200)
  assert.equal(extended.processes[0]?.cpuPercent, 42.5)
  assert.equal(extended.processes[0]?.rssBytes, 262_144 * 1_024)
  assert.ok(!/\p{Cc}/u.test(extended.processes[0]?.command ?? ''))

  const compact = parseProcessOutput([
    'COMPACT',
    '1 0 root S /sbin/init',
    '55 1 busy R /bin/sh -c top',
  ].join('\n'), 2_000)
  assert.equal(compact.total, 2)
  assert.equal(compact.processes[0]?.cpuPercent, null)
  assert.equal(compact.processes[1]?.command, '/bin/sh -c top')

  const manyLines = ['EXTENDED', ...Array.from({ length: MAX_REMOTE_PROCESSES + 25 }, (_, i) => `${i + 1} 0 root 0.1 0.1 1024 S 00:01 proc-${i + 1}`)].join('\n')
  const truncated = parseProcessOutput(manyLines, 3_000)
  assert.equal(truncated.total, MAX_REMOTE_PROCESSES + 25)
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.processes.length, MAX_REMOTE_PROCESSES)
})

test('remote protocol validators enforce strict PID, signal, request, and response bounds', () => {
  assert.ok(validPid(1))
  assert.ok(validPid(MAX_PID))
  for (const bad of [0, -1, 1.5, MAX_PID + 1, '123', Number.NaN, null]) assert.equal(validPid(bad), false)
  assert.ok(validSignal('TERM'))
  assert.ok(validSignal('KILL'))
  for (const bad of ['INT', 'HUP', '9', 'TERM;id', null]) assert.equal(validSignal(bad), false)

  const id = randomUUID()
  assert.ok(remoteRequest({ type: 'remote', requestId: id, operation: 'metrics' }))
  assert.ok(remoteRequest({ type: 'remote', requestId: id, operation: 'processes' }))
  assert.ok(remoteRequest({ type: 'remote', requestId: id, operation: 'signal', reference: randomUUID(), pid: 42, signal: 'TERM' }))
  assert.equal(remoteRequest({ type: 'remote', requestId: id, operation: 'signal', reference: randomUUID(), pid: 0, signal: 'TERM' }), false)
  assert.equal(remoteRequest({ type: 'remote', requestId: id, operation: 'exec' }), false)
  assert.ok(remoteEvent({ type: 'remote-result', requestId: id, result: { kind: 'signal', pid: 42, signal: 'KILL' } }))
  assert.equal(remoteEvent({ type: 'remote-result', requestId: id, result: { kind: 'signal', pid: -1, signal: 'KILL' } }), false)
})

class FakeProcess extends EventEmitter implements SessionProcess {
  sent: unknown[] = []
  postMessage(message: unknown) { this.sent.push(message) }
  kill() { this.emit('exit', 0); return true }
}

test('main process enforces SSH readiness, ownership, single in-flight request, and close cleanup for remote ops', async () => {
  const worker = new FakeProcess()
  const sessions = createDesktopSessions(() => worker, () => {})
  const id = sessions.open(1)
  try {
    sessions.send(1, id, JSON.stringify({ type: 'start', cols: 80, rows: 24, ssh: { host: 'host.invalid', port: 22, username: 'user', auth: { method: 'password', password: 'test' } } }))
    assert.throws(() => sessions.remote(1, id, { operation: 'metrics' }), /已连接/)
    worker.emit('message', { type: 'ready', shell: 'ssh' })
    assert.throws(() => sessions.remote(2, id, { operation: 'metrics' }), /unavailable/)
    assert.throws(() => sessions.remote(1, id, { operation: 'signal', reference: randomUUID(), pid: 0, signal: 'TERM' }), /参数无效/)
    const pending = sessions.remote(1, id, { operation: 'metrics' })
    const rejected = assert.rejects(pending, /会话已关闭/)
    assert.throws(() => sessions.remote(1, id, { operation: 'processes' }), /其他远端请求/)
    sessions.close(1, id)
    worker.kill()
    await rejected
  } finally {
    sessions.dispose()
    worker.kill()
  }
})

test('real SSH session collects metrics deltas, lists processes, signals PIDs safely, and survives exec refusal', { timeout: 45_000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'nova-remote-ops-test-'))
  const remote = await sftpFixture()
  const harness = sessionHarness(t, join(temporary, 'known-hosts'))
  t.after(async () => { await remote.close(); await rm(temporary, { recursive: true, force: true }) })

  let sampleStep = 0
  const commands: string[] = []
  remote.setExecHandler((command) => {
    commands.push(command)
    if (command.includes('__NOVA_SECTION__:')) {
      sampleStep += 1
      return buildMetricsSnapshot({
        cpuLine: sampleStep === 1 ? 'cpu  1000 0 500 8500 0 0 0 0 0 0' : 'cpu  1400 0 700 8900 0 0 0 0 0 0',
        net: sampleStep === 1
          ? 'Inter-| Receive | Transmit\n face |bytes p e d f fr c m|bytes p\n  eth0: 100000 1 0 0 0 0 0 0 50000 1'
          : 'Inter-| Receive | Transmit\n face |bytes p e d f fr c m|bytes p\n  eth0: 202400 2 0 0 0 0 0 0 101200 2',
      })
    }
    if (command.includes('for f in /proc/')) return '12345678-abcd-1234-1234-123456789abc\n1 1\n4200 9007199254740993\n4201 99\n999 98\n888 97\n777 96\n'
    if (command.includes('echo EXTENDED')) {
      return [
        'EXTENDED',
        '1 0 root 0.0 0.1 10240 Ss 1-00:00:00 /sbin/init',
        '777 1 app 1.0 2.0 100 S 00:10:00 changed',
        '888 1 app 1.0 2.0 100 S 00:10:00 exited',
        '999 1 app 1.0 2.0 100 S 00:10:00 denied',
        '4200 1 app 25.0 2.0 131072 Rl 00:10:00 /usr/bin/node app.js',
      ].join('\n')
    }
    if (command.includes("kill -TERM 4200'")) return { stdout: '', code: 0 }
    if (command.includes("kill -KILL 999'")) return { stderr: 'kill: (999) - Operation not permitted\n', code: 1 }
    if (command.includes("kill -TERM 888'")) return { stderr: 'kill: (888) - No such process\n', code: 1 }
    if (command.includes("kill -TERM 777'")) return { code: 125 }
    return { stderr: 'unexpected command', code: 1 }
  })

  const client = harness.connect()
  client.send({ type: 'start', cols: 80, rows: 24, ssh: { host: '127.0.0.1', port: remote.port, username: 'test', auth: { method: 'password', password: 'temporary' } } })
  await wait(() => client.messages.some((event) => event.type === 'host-key'))
  const key = client.messages.find((event) => event.type === 'host-key')
  assert.ok(key?.type === 'host-key')
  client.send({ type: 'host-key-response', fingerprint: key.fingerprint, accept: true })
  await wait(() => client.messages.some((event) => event.type === 'ready'))

  const firstMetrics = await client.remote({ operation: 'metrics' })
  assert.equal(firstMetrics.kind, 'metrics')
  assert.equal(firstMetrics.metrics.hostname, 'prod-node-1')
  assert.equal(firstMetrics.metrics.cpuPercent, null)

  await delay(150)
  const secondMetrics = await client.remote({ operation: 'metrics' })
  assert.equal(secondMetrics.kind, 'metrics')
  assert.equal(secondMetrics.metrics.cpuPercent, 60)
  assert.ok((secondMetrics.metrics.network?.rxRate ?? 0) > 0)

  const processes = await client.remote({ operation: 'processes' })
  assert.equal(processes.kind, 'processes')
  assert.equal(processes.list.total, 5)
  const ref = (pid: number) => processes.list.processes.find(row => row.pid === pid)?.reference ?? ''
  assert.equal(ref(1), '')
  assert.throws(() => client.remote({ operation: 'signal', pid: 1, signal: 'TERM', reference: ref(4200) }), /参数无效/)
  assert.throws(() => client.remote({ operation: 'signal', pid: 4201, signal: 'TERM', reference: ref(4200) }), /失效/)
  await assert.rejects(client.remote({ operation: 'signal', pid: 777, signal: 'TERM', reference: ref(777) }), /已变化/)
  assert.equal(processes.list.processes[0]?.pid, 4200)

  const signalled = await client.remote({ operation: 'signal', reference: ref(4200), pid: 4200, signal: 'TERM' })
  assert.deepEqual(signalled, { kind: 'signal', pid: 4200, signal: 'TERM' })
  await assert.rejects(client.remote({ operation: 'signal', reference: ref(999), pid: 999, signal: 'KILL' }), /权限不足/)
  await assert.rejects(client.remote({ operation: 'signal', reference: ref(888), pid: 888, signal: 'TERM' }), /已不存在/)

  // Disable exec channel on server: remote ops report clearly and interactive shell stays alive.
  remote.setExecHandler(undefined)
  await assert.rejects(client.remote({ operation: 'metrics' }), /未开启 SSH exec/)
  assert.ok(client.send({ type: 'input', data: 'shell-still-alive' }))
  await wait(() => client.output().includes('shell-still-alive'))
  assert.equal(commands.filter(command => command.includes("kill -TERM 4200'") && command.includes('9007199254740993')).length, 1)
  assert.throws(() => client.remote({ operation: 'signal', pid: 4200, signal: 'TERM', reference: ref(4200) }), /已连接|失效/)
})
