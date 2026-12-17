import ssh2 from 'ssh2'
import { createKnownHosts } from './known-hosts.ts'
import { connectSsh, isHostIdentity } from './ssh/connection.ts'
import { createFileChannels } from './ssh/file-connection.ts'
import { parseSshOptions } from '../shared/terminal-protocol.ts'
import { sftpRequest } from '../shared/sftp.ts'
import { record } from '../shared/settings.ts'

const parent = process.parentPort
if (!parent) throw new Error('Missing file parent')
const client = new ssh2.Client()
let connection: ReturnType<typeof connectSsh> | undefined
let ready = false
let closing = false
const channels = createFileChannels(client, event => parent.postMessage(event))

function close() {
  if (closing) return
  closing = true
  connection?.stop()
  void channels.close().finally(() => { client.destroy(); process.exit(0) })
}
process.once('SIGTERM', close)
parent.on('message', ({ data }: { data: unknown }) => {
  if (closing || !record(data)) return
  if (data.type === 'close') { close(); return }
  if (!connection && data.type === 'connect' && isHostIdentity(data.identity)) {
    const ssh = parseSshOptions(data.ssh)
    if (!ssh) { close(); return }
    connection = connectSsh(client, ssh, createKnownHosts(), () => {}, (error, reason) => {
      if (closing) return
      parent.postMessage({ type: 'file-failed', error, reason })
      close()
    }, () => {
      connection?.started()
      ready = true
      parent.postMessage({ type: 'file-ready' })
    }, data.identity)
  } else if (ready && sftpRequest(data)) channels.request(data)
  else if (data.type === 'sftp-pause' && typeof data.requestId === 'string') channels.pause(data.requestId)
  else if (data.type === 'sftp-cancel' && typeof data.requestId === 'string') channels.cancel(data.requestId)
})
