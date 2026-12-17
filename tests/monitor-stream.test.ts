import { test } from 'node:test'
import assert from 'node:assert/strict'
import { frames, startStream, streamCommand } from '../src/server/monitoring/stream.ts'
import { sftpFixture } from './helpers/sftp-fixture.ts'
import type { RemoteMetrics } from '../src/shared/remote-ops.ts'
import ssh2 from 'ssh2'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

test('frame decoder reassembles split UTF-8, coalesces packets and bounds malformed input', () => {
  const got: string[] = []
  const read = frames(body => got.push(body))
  const bytes = Buffer.from('NOVA_BEGIN 1\n主机\nNOVA_END 1\nNOVA_BEGIN 2\nsecond\nNOVA_END 2\n')
  read(bytes.subarray(0, 14))
  read(bytes.subarray(14))
  assert.deepEqual(got, ['主机', 'second'])
  assert.throws(() => read(bytes))
  assert.throws(() => frames(() => {})(Buffer.alloc(262145)))
  assert.throws(() => frames(() => {})(Buffer.from('NOVA_BEGIN 1\n' + 'x'.repeat(131072))))
  assert.throws(() => streamCommand(1))
})

test('SSH monitor receives multiple samples on one channel and closes it on unsubscribe', { timeout: 10000 }, async t => {
  const server = await sftpFixture()
  const client = new ssh2.Client()
  t.after(async () => { client.destroy(); await server.close() })
  let closed = false
  server.setExecStream((command, channel) => {
    assert.equal(command, streamCommand(3000))
    const write = (n: number) => {
      channel.write(`NOVA_BEGIN ${n}\n__NOVA_SECTION__:UNAME\nLinux\n6\nx64\nhost\n__NOVA_SECTION__:UPTIME\n10\n__NOVA_SECTION__:LOADAVG\n0 0 0\n__NOVA_SECTION__:STAT\ncpu  ${n * 10} 0 0 ${n * 10} 0 0 0 0\n__NOVA_SECTION__:MEMINFO\n__NOVA_SECTION__:DF\n__NOVA_SECTION__:NET\n\nNOVA_END ${n}\n`)
    }
    channel.resume()
    write(1)
    const timer = setTimeout(() => write(2), 300)
    channel.on('close', () => { closed = true; clearTimeout(timer) })
  })
  client.connect({ host: '127.0.0.1', port: server.port, username: 'test', password: 'temporary' })
  await once(client, 'ready')
  const samples: RemoteMetrics[] = []
  const stop = startStream(client, 3000, metrics => samples.push(metrics), error => assert.fail(error))
  t.after(stop)
  for (let i = 0; i < 100 && samples.length < 2; i++) await delay(30)
  assert.deepEqual(samples.map(sample => sample.cpuPercent), [null, 50])
  assert.equal(server.execCount(), 1)
  stop()
  for (let i = 0; i < 50 && !closed; i++) await delay(30)
  assert.ok(closed)
})
