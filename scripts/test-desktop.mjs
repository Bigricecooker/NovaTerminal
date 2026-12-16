import { spawn } from 'node:child_process'
import electron from 'electron'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { createServer } from 'vite'
import { build } from 'esbuild'

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.NOVA_DEV_SERVER
const dev = process.argv.includes('--dev')
const sidebar = process.argv.includes('--sidebar')
const sftp = process.argv.includes('--sftp')
const remoteOps = process.argv.includes('--remote-ops')
if (sftp || remoteOps) await build({ entryPoints: ['tests/helpers/sftp-fixture.ts'], outfile: 'test-results/sftp-fixture.cjs', bundle: true, platform: 'node', format: 'cjs', packages: 'external' })
let server
if (dev) {
  server = await createServer({ logLevel: 'error' })
  await server.listen()
  env.NOVA_DEV_SERVER = 'http://127.0.0.1:5180/'
}
const temporary = await mkdtemp(join(tmpdir(), 'novaterminal-desktop-test-'))
env.APPDATA = temporary
env.XDG_CONFIG_HOME = temporary
env.NOVA_TEST_PROFILE = temporary
const args = [remoteOps ? 'scripts/remote-ops-smoke.cjs' : sftp ? 'scripts/sftp-smoke.cjs' : process.argv.includes('--acceptance') ? 'scripts/p0-acceptance.cjs' : process.argv.includes('--p0') ? 'scripts/p0-smoke.cjs' : sidebar ? 'scripts/sidebar-smoke.cjs' : 'scripts/electron-smoke.cjs']
const entry = process.argv.slice(2).find((argument) => !argument.startsWith('--'))
const mockKeychain = process.platform === 'darwin' && process.argv.includes('--mock-keychain')
if (entry || mockKeychain) args.push(resolve(entry || 'out/electron/main.cjs'))
if (mockKeychain) args.push('--use-mock-keychain')
const child = spawn(electron, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
let passed = false
let cleanupFailed = false
child.stdout.on('data', (data) => { process.stdout.write(data); if (data.toString().includes('Desktop smoke passed:')) passed = true })
child.stderr.on('data', (data) => { process.stderr.write(data); if (data.toString().includes('Shell remains')) cleanupFailed = true })
child.once('error', () => { process.exitCode = 1 })
child.once('exit', async (code) => {
  process.exitCode = code === 0 && passed && !cleanupFailed ? 0 : 1
  await server?.close()
  if (dirname(resolve(temporary)) !== resolve(tmpdir()) || !basename(temporary).startsWith('novaterminal-desktop-test-')) throw new Error('Unexpected test cleanup path')
  await rm(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
})
