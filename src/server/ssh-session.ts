import { connectSsh } from './ssh/connection.ts'
import { StringDecoder } from 'node:string_decoder'
import ssh2, { type ClientChannel } from 'ssh2'
import { HIGH_WATER, LOW_WATER, MAX_BUFFER, MAX_INPUT, type ClientMessage, type ServerMessage, type SshOptions } from '../shared/terminal-protocol.ts'
import type { KnownHosts } from './known-hosts.ts'
import { createFileConnection, type FileAuthRequest } from './ssh/file-connection.ts'
import { createRemoteOperations } from './remote-ops.ts'
import { runBoundedExec, type ActiveExec } from './ssh-exec.ts'
import { parseCwdProbeOutput, type SftpEvent, type SftpRequest } from '../shared/sftp.ts'
import type { RemoteEvent, RemoteRequest } from '../shared/remote-ops.ts'
import { MAX_QUEUED_INPUT_BYTES, type InputMessage } from '../shared/terminal-input.ts'

const { Client } = ssh2
const MAX_PROBE_BYTES = 8_192
const PROBE_TIMEOUT_MS = 3_000
// Read-only probe on an independent exec channel; avoids backslashes and nested quotes for POSIX/fish/csh login shells.
const CWD_PROBE_COMMAND = `sh -c 'uname -n 2>/dev/null || echo; if [ -d "/proc/$$" ]; then read -r l < "/proc/$PPID/stat" 2>/dev/null; r=\${l##*") "}; set -f; set -- $r; p2=$2; t1=$5; set +f; f() { fp=$1; fc=$2; fs=$3; for x in $fc; do [ "$x" = "$fs" ] && continue; read -r l < "/proc/$x/stat" 2>/dev/null || continue; r=\${l##*") "}; set -f; set -- $r; set +f; if [ "$2" = "$fp" ] && [ -n "$5" ] && [ "$5" != "0" ]; then s=$x; g=$6; return 0; fi; done; return 1; }; s=; g=; c=; [ -r "/proc/$PPID/task/$PPID/children" ] && read -r c < "/proc/$PPID/task/$PPID/children"; [ -n "$c" ] && f "$PPID" "$c" "$$"; if [ -z "$s" ] && [ "$t1" = "0" ] && [ -n "$p2" ] && [ -r "/proc/$p2/task/$p2/children" ]; then read -r c < "/proc/$p2/task/$p2/children"; [ -n "$c" ] && f "$p2" "$c" "$PPID"; fi; if [ -z "$s" ]; then for d in /proc/[0-9]*/stat; do x=\${d#/proc/}; x=\${x%/stat}; [ "$x" = "$$" ] && continue; read -r l < "$d" 2>/dev/null || continue; r=\${l##*") "}; set -f; set -- $r; set +f; case "$5" in ""|0) continue ;; esac; if [ "$2" = "$PPID" ]; then s=$x; g=$6; break; fi; if [ "$t1" = "0" ] && [ "$2" = "$p2" ] && [ "$x" != "$PPID" ]; then s=$x; g=$6; fi; done; fi; for p in "$g" "$s"; do [ -n "$p" ] && [ "$p" -gt 0 ] 2>/dev/null || continue; d=$(readlink "/proc/$p/cwd" 2>/dev/null || { cd -P "/proc/$p/cwd" 2>/dev/null && pwd -P; }); if [ -n "$d" ] && [ -d "$d" ]; then printf "%s" "$d"; break; fi; done; elif command -v ps >/dev/null 2>&1 && command -v lsof >/dev/null 2>&1; then set -f; set -- $(ps -o ppid=,tty= -p "$PPID" 2>/dev/null); p2=$1; t1=$2; set +f; ps -o pid=,ppid=,tty=,tpgid= -A 2>/dev/null | { s=; g=; while read -r x pp tt tg; do case "$tt" in "?"|"??"|"") continue ;; esac; if [ "$pp" = "$PPID" ] && [ "$x" != "$$" ]; then s=$x; g=$tg; break; fi; case "$t1" in "?"|"??"|"") if [ "$pp" = "$p2" ] && [ "$x" != "$PPID" ]; then s=$x; g=$tg; fi ;; esac; done; for p in "$g" "$s"; do [ -n "$p" ] && [ "$p" -gt 0 ] 2>/dev/null || continue; d=$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | while IFS= read -r ln; do if [ "\${ln#n/}" != "$ln" ]; then printf "%s" "\${ln#n}"; break; fi; done); if [ -n "$d" ] && [ -d "$d" ]; then printf "%s" "$d"; break; fi; done; }; fi'`

export function createSshSession(
  options: SshOptions, cols: number, rows: number,
  knownHosts: KnownHosts, send: (message: ServerMessage) => void,
  sendSftp: (event: SftpEvent | FileAuthRequest) => void,
  sendRemote: (event: RemoteEvent) => void = () => {},
) {
  const { host, port, username } = options
  const client = new Client()
  const files = createFileConnection(client, knownHosts, sendSftp)
  const remoteOps = createRemoteOperations(client, sendRemote)
  let channel: ClientChannel | undefined
  let finished = false
  let pending = 0
  let paused = false
  let lastAck = Date.now()
  let exitCode = 0
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')

  let closing: Promise<void> | undefined
  let probeUnsupported = false
  let probeQueued = false
  let probe: ActiveExec | undefined
  const clearProbe = () => {
    if (!probe) return
    probe.cancel()
    probe = undefined
  }
  const probeCwd = () => {
    if (finished || !channel || probeUnsupported) return
    if (probe) { probeQueued = true; return }
    const current = runBoundedExec(client, CWD_PROBE_COMMAND, { timeoutMs: PROBE_TIMEOUT_MS, maxStdoutBytes: MAX_PROBE_BYTES })
    probe = current
    void current.promise.then((outcome) => {
      if (probe !== current) return
      probe = undefined
      if (!outcome.ok) {
        if (outcome.reason === 'unsupported') { probeUnsupported = true; probeQueued = false; return }
        if (outcome.reason === 'timeout') { probeQueued = false; return }
      } else if (!finished) {
        const parsed = parseCwdProbeOutput(outcome.stdout)
        if (parsed) send({ type: 'cwd', ...parsed })
      }
      if (probeQueued && !finished && channel) { probeQueued = false; probeCwd() }
    })
  }
  const close = (): Promise<void> => {
    if (closing) return closing
    finished = true
    connection.stop()
    probeQueued = false
    clearProbe()
    remoteOps.close()
    clearInterval(watchdog)
    closing = files.close().finally(() => { channel?.destroy(); client.destroy() })
    return closing
  }
  const fail = (message: string) => {
    if (finished) return
    void close()
    send({ type: 'error', message })
  }
  const output = (data: string) => {
    if (finished || !data) return
    pending += data.length
    if (pending > MAX_BUFFER) { fail('SSH 输出超过缓冲限制，会话已关闭。'); return }
    for (let offset = 0; offset < data.length; offset += MAX_INPUT) {
      send({ type: 'output', data: data.slice(offset, offset + MAX_INPUT) })
    }
    if (pending >= HIGH_WATER && !paused) {
      paused = true
      lastAck = Date.now()
      channel?.pause()
      channel?.stderr.pause()
    }
  }
  const watchdog = setInterval(() => {
    if (paused && Date.now() - lastAck > 30_000) fail('SSH 输出确认超时，会话已关闭。')
  }, 5_000)
  watchdog.unref()

  const connection = connectSsh(client, options, knownHosts, send, fail, (identity, reusable) => {
    files.bind(identity, reusable)
    client.shell({ term: 'xterm-256color', cols, rows }, (error, stream) => {
      if (finished) { stream?.destroy(); return }
      if (error) { fail('服务器无法打开交互式 SSH 终端。'); return }
      connection.started()
      channel = stream
      send({ type: 'ready', shell: `${username}@${host}:${port}` })
      stream.on('data', (data: Buffer) => output(stdoutDecoder.write(data)))
      stream.stderr.on('data', (data: Buffer) => output(stderrDecoder.write(data)))
      stream.stderr.on('error', () => fail('SSH 标准错误通道异常，会话已关闭。'))
      stream.on('exit', (code: number | null) => { exitCode = code ?? 128 })
      stream.on('error', () => fail('SSH 终端通道异常，会话已关闭。'))
      stream.on('close', () => {
        if (finished) return
        for (const decoder of [stdoutDecoder, stderrDecoder]) output(decoder.end())
        if (finished) return
        void close()
        send({ type: 'exit', code: exitCode })
      })
    })
  })

  return {
    close,
    sftp: (request: SftpRequest) => {
      if (finished || !channel) { sendSftp({ type: 'sftp-result', requestId: request.requestId, error: 'SSH 会话尚未就绪或已关闭。' }); return }
      files.request(request)
    },
    authorizeFile: files.authorize,
    cancelSftp: files.cancel,
    remote: (request: RemoteRequest) => {
      if (finished || !channel) { sendRemote({ type: 'remote-result', requestId: request.requestId, error: 'SSH 会话尚未就绪或已关闭。' }); return }
      remoteOps.request(request)
    },
    writeInput: (data: Buffer) => {
      if (finished || !channel?.writable || channel.writableLength + data.length > MAX_QUEUED_INPUT_BYTES) return false
      channel.write(data)
      return true
    },
    handle: (message: Exclude<ClientMessage, InputMessage>) => {
      if (finished) return
      if (message.type === 'host-key-response') {
        connection.confirm(message)
        return
      }
      if (!channel) { fail('SSH 尚未连接，无法发送终端操作。'); return }
      switch (message.type) {
        case 'resize': channel.setWindow(message.rows, message.cols, 0, 0); break
        case 'clear': break // xterm clears locally; never inject commands into the remote Shell.
        case 'probe-cwd': probeCwd(); break
        case 'ack':
          if (message.count > pending) { fail('SSH 输出确认无效。'); return }
          pending -= message.count
          lastAck = Date.now()
          if (paused && pending <= LOW_WATER) {
            paused = false
            channel.resume()
            channel.stderr.resume()
          }
          break
        case 'start': fail('SSH 会话已经启动。'); break
      }
    },
  }
}

export type SshSession = ReturnType<typeof createSshSession>
