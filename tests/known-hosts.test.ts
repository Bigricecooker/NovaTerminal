import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createKnownHosts, hostKeyAlgorithm } from '../src/server/known-hosts.ts'

const host = 'example.invalid'
const algorithm = 'ssh-ed25519'
const fingerprint = `SHA256:${'A'.repeat(43)}`
const changed = `SHA256:${'B'.repeat(43)}`

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'nova-known-hosts-test-'))
  t.after(async () => {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()))
    assert.match(basename(directory), /^nova-known-hosts-test-/)
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

test('independent host stores concurrently trust the same fingerprint', async (t) => {
  const directory = await fixture(t)
  const stores = Array.from({ length: 4 }, () => createKnownHosts(directory))
  const results = await Promise.allSettled(stores.map((store) => store.trust(host, 22, fingerprint, algorithm)))
  for (const result of results) assert.equal(result.status, 'fulfilled')
  for (const store of stores) assert.equal(await store.lookup(host, 22, algorithm), fingerprint)
  assert.equal((await readdir(directory)).length, 1)
})

test('competing fingerprints never replace the winning host record', async (t) => {
  const directory = await fixture(t)
  const first = createKnownHosts(directory)
  const second = createKnownHosts(directory)
  const results = await Promise.allSettled([first.trust(host, 22, fingerprint, algorithm), second.trust(host, 22, changed, algorithm)])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  const winner = results[0]?.status === 'fulfilled' ? fingerprint : changed
  assert.equal(await first.lookup(host, 22, algorithm), winner)
  assert.equal(await second.lookup(host, 22, algorithm), winner)
  assert.equal((await readdir(directory)).length, 1)
})

test('corrupt host records are rejected and preserved; later writes still work', async (t) => {
  const directory = await fixture(t)
  const store = createKnownHosts(directory)
  await store.trust(host, 22, fingerprint, algorithm)
  const name = (await readdir(directory))[0]
  assert.ok(name)
  const path = join(directory, name)
  await writeFile(path, 'invalid-json')
  await assert.rejects(store.lookup(host, 22, algorithm))
  await assert.rejects(store.trust(host, 22, fingerprint, algorithm))
  assert.equal(await readFile(path, 'utf8'), 'invalid-json')
  await store.trust(host, 2222, changed, algorithm)
  assert.equal(await store.lookup(host, 2222, algorithm), changed)
})

test('host key wire algorithm rejects truncated, oversized and non-ASCII names', () => {
  const name = Buffer.from([0, 0, 0, 3, 97, 45, 98])
  assert.equal(hostKeyAlgorithm(name), 'a-b')
  for (const invalid of [name.subarray(0, 3), name.subarray(0, 5), Buffer.alloc(4),
    Buffer.from([0, 0, 0, 1, 225]), Buffer.from([0, 0, 0, 1, 47]), Buffer.alloc(69, 65)]) {
    assert.equal(hostKeyAlgorithm(invalid), null)
  }
})

test('algorithm pins coexist, legacy pins remain binding and damaged records fail closed', async (t) => {
  const directory = await fixture(t)
  const store = createKnownHosts(directory)
  const rsa = 'ssh-rsa'
  await store.trust(host, 22, fingerprint, algorithm)
  await store.trust(host, 22, changed, rsa)
  assert.equal(await store.lookup(host, 22, rsa), changed)
  assert.equal(await store.lookup(host, 22, algorithm), fingerprint)
  await assert.rejects(store.trust(host, 22, changed, algorithm))
  const recordPath = (fields: (string | number)[]) => join(directory, createHash('sha256').update(JSON.stringify(fields)).digest('hex') + '.json')
  const legacy = recordPath([host, 2222])
  const contents = JSON.stringify({ host, port: 2222, fingerprint })
  await writeFile(legacy, contents)
  await store.trust(host, 2222, fingerprint, algorithm)
  assert.equal(await store.lookup(host, 2222, rsa), fingerprint)
  await assert.rejects(store.trust(host, 2222, changed, rsa))
  assert.equal(await readFile(legacy, 'utf8'), contents)
  await writeFile(recordPath([host, 22, algorithm]), JSON.stringify({ host, port: 22, algorithm: rsa, fingerprint }))
  await assert.rejects(store.lookup(host, 22, algorithm))
  await writeFile(recordPath([host, 2222, rsa]), JSON.stringify({ host, port: 2222, algorithm: rsa, fingerprint: changed }))
  await assert.rejects(store.lookup(host, 2222, rsa))
  await assert.rejects(store.trust(host, 2222, changed, rsa))
  await writeFile(legacy, '{}')
  await assert.rejects(store.lookup(host, 2222, rsa))
})
