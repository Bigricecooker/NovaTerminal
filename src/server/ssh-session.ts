import { createHash } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import ssh2, { type ClientChannel, type ConnectConfig } from 'ssh2'
import { HIGH_WATER, LOW_WATER, MAX_BUFFER, MAX_INPUT, SSH_HANDSHAKE_TIMEOUT, SSH_START_TIMEOUT, type ClientMessage, type ServerMessage, type SshOptions } from '../shared/terminal-protocol.ts'
import { hostKeyAlgorithm, type KnownHosts } from './known-hosts.ts'
import { createSftpOperations } from './sftp.ts'
import { parseCwdProbeOutput, type SftpEvent, type SftpRequest } from '../shared/sftp.ts'
import { MAX_QUEUED_INPUT_BYTES, type InputMessage } from '../shared/terminal-input.ts'

const { Client } = ssh2
const MAX_PROBE_BYTES = 8_192
const PROBE_TIMEOUT_MS = 3_000
// Read-only probe on an independent exec channel; avoids backslashes and nested quotes for POSIX/fish/csh login shells.
const CWD_PROBE_COMMAND = `sh -c 'uname -n 2>/dev/null || echo; if [ -d "/proc/$$" ]; then read -r l < "/proc/$PPID/stat" 2>/dev/null; r=\${l##*") "}; set -f; set -- $r; p2=$2; t1=$5; set +f; f() { fp=$1; fc=$2; fs=$3; for x in $fc; do [ "$x" = "$fs" ] && continue; read -r l < "/proc/$x/stat" 2>/dev/null || continue; r=\${l##*") "}; set -f; set -- $r; set +f; if [ "$2" = "$fp" ] && [ -n "$5" ] && [ "$5" != "0" ]; then s=$x; g=$6; return 0; fi; done; return 1; }; s=; g=; c=; [ -r "/proc/$PPID/task/$PPID/children" ] && read -r c < "/proc/$PPID/task/$PPID/children"; [ -n "$c" ] && f "$PPID" "$c" "$$"; if [ -z "$s" ] && [ "$t1" = "0" ] && [ -n "$p2" ] && [ -r "/proc/$p2/task/$p2/children" ]; then read -r c < "/proc/$p2/task/$p2/children"; [ -n "$c" ] && f "$p2" "$c" "$PPID"; fi; if [ -z "$s" ]; then for d in /proc/[0-9]*/stat; do x=\${d#/proc/}; x=\${x%/stat}; [ "$x" = "$$" ] && continue; read -r l < "$d" 2>/dev/null || continue; r=\${l##*") "}; set -f; set -- $r; set +f; case "$5" in ""|0) continue ;; esac; if [ "$2" = "$PPID" ]; then s=$x; g=$6; break; fi; if [ "$t1" = "0" ] && [ "$2" = "$p2" ] && [ "$x" != "$PPID" ]; then s=$x; g=$6; fi; done; fi; for p in "$g" "$s"; do [ -n "$p" ] && [ "$p" -gt 0 ] 2>/dev/null || continue; d=$(readlink "/proc/$p/cwd" 2>/dev/null || { cd -P "/proc/$p/cwd" 2>/dev/null && pwd -P; }); if [ -n "$d" ] && [ -d "$d" ]; then printf "%s" "$d"; break; fi; done; elif command -v ps >/dev/null 2>&1 && command -v lsof >/dev/null 2>&1; then set -f; set -- $(ps -o ppid=,tty= -p "$PPID" 2>/dev/null); p2=$1; t1=$2; set +f; ps -o pid=,ppid=,tty=,tpgid= -A 2>/dev/null | { s=; g=; while read -r x pp tt tg; do case "$tt" in "?"|"??"|"") continue ;; esac; if [ "$pp" = "$PPID" ] && [ "$x" != "$$" ]; then s=$x; g=$tg; break; fi; case "$t1" in "?"|"??"|"") if [ "$pp" = "$p2" ] && [ "$x" != "$PPID" ]; then s=$x; g=$tg; fi ;; esac; done; for p in "$g" "$s"; do [ -n "$p" ] && [ "$p" -gt 0 ] 2>/dev/null || continue; d=$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | while IFS= read -r ln; do if [ "\${ln#n/}" != "$ln" ]; then printf "%s" "\${ln#n}"; break; fi; done); if [ -n "$d" ] && [ -d "$d" ]; then printf "%s" "$d"; break; fi; done; }; fi'`

export function createSshSession(
  options: SshOptions, cols: number, rows: number,
  knownHosts: KnownHosts, send: (message: ServerMessage) => void,
  sendSftp: (event: SftpEvent) => void,
) {
  const { host, port, username } = options
  const client = new Client()
  const files = createSftpOperations(client, sendSftp)
  let channel: ClientChannel | undefined
  let keyboardPassword = options.auth.method === 'password' ? options.auth.password : undefined
  let triedKeyboard = false
  const interactiveError = '服务器要求交互式或多因素验证，当前版本暂不支持。'
  let finished = false
  let pending = 0
  let paused = false
  let lastAck = Date.now()
  let exitCode = 0
  let verification: { algorithm: string; fingerprint: string; done: () => void } | undefined
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')

  let phaseTimer: ReturnType<typeof setTimeout> | undefined
  let closing: Promise<void> | undefined
  let probeUnsupported = false
  let probeQueued = false
  let probe: { stream?: ClientChannel; timer: ReturnType<typeof setTimeout> } | undefined
  const clearProbe = () => {
    if (!probe) return
    clearTimeout(probe.timer)
    probe.stream?.destroy()
    probe = undefined
  }
  const probeCwd = () => {
    if (finished || !channel || probeUnsupported) return
    if (probe) { probeQueued = true; return }
    const current: { stream?: ClientChannel; timer: ReturnType<typeof setTimeout> } = {
      timer: setTimeout(() => {
        if (probe !== current) return
        probeQueued = false
        clearProbe()
      }, PROBE_TIMEOUT_MS),
    }
    current.timer.unref()
    probe = current
    const finish = (disable = false) => {
      if (probe !== current) return
      clearTimeout(current.timer)
      probe = undefined
      if (disable) { probeUnsupported = true; probeQueued = false; return }
      if (probeQueued && !finished && channel) { probeQueued = false; probeCwd() }
    }
    try {
      client.exec(CWD_PROBE_COMMAND, (error, stream) => {
        if (finished || probe !== current) { stream?.destroy(); return }
        if (error) { finish(true); return }
        current.stream = stream
        const chunks: Buffer[] = []
        let bytes = 0
        let overflow = false
        stream.stderr.resume()
        stream.stderr.on('error', () => {})
        stream.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > MAX_PROBE_BYTES) { overflow = true; stream.destroy(); return }
          chunks.push(chunk)
        })
        stream.on('error', () => finish())
        stream.on('close', () => {
          if (!finished && !overflow && probe === current) {
            const parsed = parseCwdProbeOutput(Buffer.concat(chunks).toString('utf8'))
            if (parsed) send({ type: 'cwd', ...parsed })
          }
          finish()
        })
      })
    } catch { finish(true) }
  }
  const close = (): Promise<void> => {
    if (closing) return closing
    finished = true
    keyboardPassword = undefined
    probeQueued = false
    clearProbe()
    clearTimeout(phaseTimer)
    clearInterval(watchdog)
    verification = undefined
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

  const config: ConnectConfig = {
    host, port, username,
    readyTimeout: SSH_START_TIMEOUT, keepaliveInterval: 15_000, keepaliveCountMax: 3,
    hostVerifier: (key: Buffer, callback: (trusted: boolean) => void) => {
      clearTimeout(phaseTimer)
      const trusted = () => {
        if (!channel) phaseTimer = setTimeout(() => fail('SSH 认证或打开终端超时，请检查服务器状态。'), SSH_HANDSHAKE_TIMEOUT)
        callback(true)
      }
      const algorithm = hostKeyAlgorithm(key)
      if (!algorithm) { fail('服务器主机密钥格式无效，连接已阻止。'); return }
      const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
      void knownHosts.lookup(host, port, algorithm).then((previous) => {
        if (finished) return
        if (previous === fingerprint) { trusted(); return }
        if (previous !== null) {
          fail(`SSH 主机指纹已变化，连接已阻止。已记录：${previous}；当前：${fingerprint}。请联系服务器管理员核实。`)
          return
        }
        verification = { algorithm, fingerprint, done: trusted }
        send({ type: 'host-key', host, port, fingerprint })
      }).catch(() => fail('无法读取 SSH 主机指纹记录，连接已阻止。'))
    },
    ...(options.auth.method === 'password'
      ? {
          password: options.auth.password, tryKeyboard: true,
          authHandler(methods, partial) {
            if (!methods) return 'password'
            if (partial) { fail(interactiveError); return false }
            if (!triedKeyboard && methods.includes('keyboard-interactive')) {
              triedKeyboard = true
              return 'keyboard-interactive'
            }
            return false
          },
        }
      : { privateKey: options.auth.privateKey, passphrase: options.auth.passphrase, authHandler: ['publickey'] }),
  }

  client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
    const prompt = prompts[0]
    if (!finished && keyboardPassword !== undefined && prompts.length === 1 && prompt?.echo === false
      && /^(?:password:|密码：)$/i.test(prompt.prompt.trim())) {
      const secret = keyboardPassword
      keyboardPassword = undefined
      finish([secret])
      return
    }
    finish([])
    fail(interactiveError)
  })
  client.on('error', (error: Error & { level?: string }) => {
    fail(error.level === 'client-authentication'
      ? 'SSH 认证失败，请检查用户名、密码或私钥。'
      : 'SSH 连接失败，请检查主机、端口、网络及服务器配置。')
  })
  client.on('close', () => {
    if (!finished) fail('SSH 连接已断开。')
  })
  client.on('ready', () => {
    // Do not retain authentication material in our connection configuration.
    keyboardPassword = undefined
    delete config.password
    delete config.privateKey
    delete config.passphrase
    client.shell({ term: 'xterm-256color', cols, rows }, (error, stream) => {
      if (finished) { stream?.destroy(); return }
      if (error) { fail('服务器无法打开交互式 SSH 终端。'); return }
      clearTimeout(phaseTimer)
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

  // Start on the next microtask so the owner has installed its cleanup handle.
  queueMicrotask(() => {
    if (finished) return
    phaseTimer = setTimeout(() => fail('SSH 连接超时，请检查主机、端口和网络。'), SSH_HANDSHAKE_TIMEOUT)
    try { client.connect(config) }
    catch { fail('无法启动 SSH 连接，请检查私钥格式及连接参数。') }
  })

  return {
    close,
    sftp: (request: SftpRequest) => {
      if (finished || !channel) { sendSftp({ type: 'sftp-result', requestId: request.requestId, error: 'SSH 会话尚未就绪或已关闭。' }); return }
      files.request(request)
    },
    cancelSftp: files.cancel,
    writeInput: (data: Buffer) => {
      if (finished || !channel?.writable || channel.writableLength + data.length > MAX_QUEUED_INPUT_BYTES) return false
      channel.write(data)
      return true
    },
    handle: (message: Exclude<ClientMessage, InputMessage>) => {
      if (finished) return
      if (message.type === 'host-key-response') {
        const request = verification
        if (!request || request.fingerprint !== message.fingerprint) { fail('SSH 主机指纹确认无效。'); return }
        verification = undefined
        if (!message.accept) { fail('已拒绝 SSH 主机指纹，连接已取消。'); return }
        void knownHosts.trust(host, port, request.fingerprint, request.algorithm).then(() => {
          if (!finished) request.done()
        }).catch(() => fail('无法安全保存主机指纹，连接已阻止。'))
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
