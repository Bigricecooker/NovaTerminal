import { createHash } from 'node:crypto'
import type { Client, ConnectConfig } from 'ssh2'
import { SSH_HANDSHAKE_TIMEOUT, SSH_START_TIMEOUT, type ClientMessage, type ServerMessage, type SshOptions } from '../../shared/terminal-protocol.ts'
import { hostKeyAlgorithm, type KnownHosts } from '../known-hosts.ts'

export type HostIdentity = { algorithm: string; fingerprint: string }

export function connectSsh(
  client: Client, options: SshOptions, knownHosts: KnownHosts,
  send: (message: ServerMessage) => void, fail: (message: string, reason?: 'handshake-timeout' | 'connection-limit') => void,
  ready: (identity: HostIdentity, reusable: boolean) => void,
  pin?: HostIdentity,
) {
  const { host, port, username } = options
  let identity: HostIdentity | undefined
  let phaseTimer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let verification: (HostIdentity & { done: () => void }) | undefined
  let keyboardPassword = options.auth.method === 'password' ? options.auth.password : undefined
  let triedKeyboard = false
  const interactiveError = '服务器要求交互式或多因素验证，当前版本暂不支持。'
  let finished = false

  const config: ConnectConfig = {
    host, port, username,
    readyTimeout: SSH_START_TIMEOUT, keepaliveInterval: 15_000, keepaliveCountMax: 3,
    hostVerifier: (key: Buffer, callback: (trusted: boolean) => void) => {
      clearTimeout(phaseTimer)
      const algorithm = hostKeyAlgorithm(key)
      if (!algorithm) { fail('服务器主机密钥格式无效，连接已阻止。'); return }
      const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
      if (pin && (pin.algorithm !== algorithm || pin.fingerprint !== fingerprint)) {
        fail('文件连接与终端主机身份不一致，已阻止连接。')
        return
      }
      const trusted = () => {
        identity = { algorithm, fingerprint }
        if (!started) phaseTimer = setTimeout(() => fail('SSH 认证或打开终端超时，请检查服务器状态。'), SSH_HANDSHAKE_TIMEOUT)
        callback(true)
      }
      void knownHosts.lookup(host, port, algorithm).then((previous) => {
        if (finished) return
        if (previous === fingerprint) { trusted(); return }
        if (previous !== null) {
          fail(`SSH 主机指纹已变化，连接已阻止。已记录：${previous}；当前：${fingerprint}。请联系服务器管理员核实。`)
          return
        }
        if (pin) { fail('文件连接无法确认原主机信任记录。'); return }
        verification = { algorithm, fingerprint, done: trusted }
        send({ type: 'host-key', host, port, fingerprint })
      }).catch(() => fail('无法读取 SSH 主机指纹记录，连接已阻止。'))
    },
    ...(options.auth.method === 'password'
      ? {
          password: options.auth.password, tryKeyboard: !pin,
          authHandler(methods, partial) {
            if (!methods) return 'password'
            if (partial) { fail(interactiveError); return false }
            if (!pin && !triedKeyboard && methods.includes('keyboard-interactive')) {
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
    // SSH_DISCONNECT_TOO_MANY_CONNECTIONS. Never infer this from server text.
    if (pin && !started && 'code' in error && error.code === 12) {
      fail('服务器限制额外连接。', 'connection-limit')
      return
    }
    fail(error.level === 'client-authentication'
      ? 'SSH 认证失败，请检查用户名、密码或私钥。'
      : 'SSH 连接失败，请检查主机、端口、网络及服务器配置。')
  })
  client.on('close', () => {
    if (!finished) fail('SSH 连接已断开。')
  })
  client.on('ready', () => {
    if (finished || !identity) return
    clearSecrets()
    ready(identity, !triedKeyboard)
  })

  function clearSecrets() {
    keyboardPassword = undefined
    // ssh2 copies credentials from ConnectConfig into its own runtime config.
    if ('config' in client && client.config && typeof client.config === 'object') {
      for (const key of ['password', 'privateKey', 'passphrase']) Reflect.deleteProperty(client.config, key)
    }
    delete config.password
    delete config.privateKey
    delete config.passphrase
  }

  // Start on the next microtask so the owner has installed its cleanup handle.
  queueMicrotask(() => {
    if (finished) return
    phaseTimer = setTimeout(() => fail('SSH 连接超时，请检查主机、端口和网络。', 'handshake-timeout'), SSH_HANDSHAKE_TIMEOUT)
    try { client.connect(config) }
    catch { fail('无法启动 SSH 连接，请检查私钥格式及连接参数。') }
  })

  return {
    started() {
      started = true
      clearTimeout(phaseTimer)
    },
    stop() {
      finished = true
      clearTimeout(phaseTimer)
      verification = undefined
      clearSecrets()
    },
    confirm(message: Extract<ClientMessage, { type: 'host-key-response' }>) {
      const request = verification
      if (!request || request.fingerprint !== message.fingerprint) { fail('SSH 主机指纹确认无效。'); return }
      verification = undefined
      if (!message.accept) { fail('已拒绝 SSH 主机指纹，连接已取消。'); return }
      void knownHosts.trust(host, port, request.fingerprint, request.algorithm).then(() => {
        if (!finished) request.done()
      }).catch(() => fail('无法安全保存主机指纹，连接已阻止。'))
    },
  }
}

export function isHostIdentity(value: unknown): value is HostIdentity {
  return typeof value === 'object' && value !== null && 'algorithm' in value && typeof value.algorithm === 'string'
    && /^[a-z0-9@._-]{1,64}$/.test(value.algorithm) && 'fingerprint' in value && typeof value.fingerprint === 'string'
    && /^SHA256:[a-zA-Z0-9+/]{43}$/.test(value.fingerprint)
}
