import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, protocol, safeStorage, shell, utilityProcess } from 'electron'
import { join, basename, posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { open as openFile } from 'node:fs/promises'
import { DESKTOP_CHANNELS, WINDOW_CHANNELS, DIRECTORY_CHANNEL, CREDENTIAL_CHANNELS, SETTINGS_CHANNELS, CLIPBOARD_CHANNELS, LINK_CHANNEL, EXIT_CHANNELS, TRANSFER_CHANNELS } from '../shared/desktop-api.ts'
import { createCredentialStore, readPrivateKeyFile } from './credential-store.ts'
import { credentialId, parseLocalDirectory, parseSshCredentialInput } from '../shared/terminal-protocol.ts'
import { APP_URL, DEV_URL, assetPath, trustedFrame, windowAction } from './security.ts'
import { planDirectory } from './transfers/directory.ts'
import { createTransfers } from './transfers/manager.ts'
import { TASK_CHANNELS, inProgress } from '../shared/transfers.ts'
import { createDesktopSessions } from './sessions.ts'
import { atomicWrite, createSettingsStore } from './settings-store.ts'
import type { Platform, SettingsSnapshot } from '../shared/settings.ts'
import { MAX_COPY, MAX_PASTE, externalUrl } from '../shared/terminal-interactions.ts'
import { createExitCoordinator } from './exit-coordinator.ts'
import { MAX_TRANSFER_BYTES, exportConnections, parseConnectionImport } from '../shared/connection-transfer.ts'
import { MAX_ASSET_DOCUMENT_UNITS, parseAssetDocument } from '../shared/assets.ts'
import { SFTP_CHANNELS, remotePath, remoteName } from '../shared/sftp.ts'
import { REMOTE_CHANNELS, validPid, validReference, validSignal } from '../shared/remote-ops.ts'

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
app.setName('NovaTerminal')
const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) app.exit(0)
const dev = !app.isPackaged && process.env.NOVA_DEV_SERVER === DEV_URL
const rendererUrl = dev ? DEV_URL : APP_URL
let window: BrowserWindow | null = null
let quitting = false
let pickingPrivateKey = false
const privateKeyTokens = new Map<string, { path: string; owner: number; savedId?: string }>()
let pickerGeneration = 0
let pickingDirectory = false
let transferring = false
let credentialsRecovered = false
const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
let settings: ReturnType<typeof createSettingsStore>
function settingsSnapshot(): SettingsSnapshot {
  const values = settings.get()
  return { values, platform, warning: settings.warning(), dark: values.theme === 'dark' || values.theme === 'system' && nativeTheme.shouldUseDarkColors }
}
function publishSettings() {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(SETTINGS_CHANNELS.event, settingsSnapshot())
}
const credentialStore = () => createCredentialStore(join(app.getPath('userData'), 'ssh-credentials', dev ? 'development' : 'desktop'), {
  available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())),
  encrypt: (value) => safeStorage.encryptString(value), decrypt: (value) => safeStorage.decryptString(value),
})
const sessions = createDesktopSessions(
  () => utilityProcess.fork(join(__dirname, 'session-worker.cjs'), [], { stdio: 'ignore', serviceName: 'NovaTerminal Session' }),
  (owner, event) => {
    if (window && !window.isDestroyed() && window.webContents.id === owner && !window.webContents.isDestroyed()) {
      window.webContents.send(DESKTOP_CHANNELS.event, event)
    }
  },
  (reference) => credentialStore().load(reference),
  () => settings.get(),
  (owner, event, checkpoint, publishing) => {
    transfers.progress(owner, event, checkpoint, publishing)
    if (window && !window.isDestroyed() && window.webContents.id === owner && !window.webContents.isDestroyed()) window.webContents.send(SFTP_CHANNELS.progress, event)
  },
  () => utilityProcess.fork(join(__dirname, 'file-worker.cjs'), [], { stdio: 'ignore', serviceName: 'NovaTerminal Files' }),
)
const transfers = createTransfers(sessions, (owner, snapshot) => {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.id === owner) {
    window.webContents.send(TASK_CHANNELS.change, snapshot)
  }
}, () => settings.get(), () => join(app.getPath('userData'), 'transfers', dev ? 'development.json' : 'desktop.json'),
async (direction, localPath) => {
  const current = window
  if (!current || current.isDestroyed()) return false
  const selected = direction === 'upload'
    ? (await dialog.showOpenDialog(current, { title: '继续上传 · 重新选择原文件', properties: ['openFile'] })).filePaths[0]
    : (await dialog.showSaveDialog(current, { title: '继续下载 · 重新选择原目标', defaultPath: basename(localPath) })).filePath
  if (!selected) return false
  if (selected !== localPath) throw new Error('所选路径与原任务不同，已停止恢复。')
  return current === window && !current.isDestroyed()
})
const exit = createExitCoordinator((id) => {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(EXIT_CHANNELS.request, id)
}, () => {
  void sessions.shutdown().finally(() => { quitting = true; app.quit() })
})
function requestExit() {
  const owner = window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window.webContents.id : undefined
  exit.begin(owner !== undefined && (settings?.get().confirmExit || transfers.list(owner).tasks.some(inProgress)))
}

function authorize(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): number {
  if (!window || window.isDestroyed() || !event.senderFrame
    || !trustedFrame(event.sender.id, window.webContents.id, event.senderFrame === event.sender.mainFrame, event.senderFrame.url, rendererUrl)) {
    throw new Error('Untrusted terminal request')
  }
  return event.sender.id
}

async function createWindow() {
  const current = new BrowserWindow({
    title: 'NovaTerminal', width: 1200, height: 800, minWidth: 720, minHeight: 480, show: false,
    backgroundColor: settingsSnapshot().dark ? '#171717' : '#ffffff', frame: false,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  })
  window = current
  const publishState = () => {
    if (!current.webContents.isDestroyed()) current.webContents.send(WINDOW_CHANNELS.event, { maximized: current.isMaximized() })
  }
  current.on('maximize', publishState)
  current.on('unmaximize', publishState)
  if (dev) current.webContents.on('before-input-event', (event, input) => {
    const shortcut = input.key === 'F12' || input.key.toLowerCase() === 'i'
      && (process.platform === 'darwin' ? input.meta && input.alt : input.control && input.shift)
    if (input.type === 'keyDown' && shortcut) { event.preventDefault(); current.webContents.toggleDevTools() }
  })
  current.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  current.webContents.session.setPermissionCheckHandler(() => false)
  current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  current.webContents.on('will-navigate', (event) => { if (event.url !== rendererUrl) event.preventDefault() })
  current.webContents.on('will-attach-webview', (event) => event.preventDefault())
  current.webContents.on('render-process-gone', () => { sessions.closeOwner(current.webContents.id); exit.unavailable() })
  current.webContents.on('did-start-loading', () => {
    pickerGeneration++
    privateKeyTokens.clear()
    credentialsRecovered = false
    transfers.clear(current.webContents.id, true)
    sessions.closeOwner(current.webContents.id)
    transfers.restore(current.webContents.id)
  })
  current.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    requestExit()
  })
  current.on('query-session-end', () => { exit.begin(false) })
  current.on('closed', () => { if (window === current) { privateKeyTokens.clear(); window = null } })
  current.once('ready-to-show', () => current.show())
  await current.loadURL(rendererUrl)
}

app.on('second-instance', () => {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
})

if (primaryInstance) void app.whenReady().then(async () => {
  Menu.setApplicationMenu(process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }])
    : null)
  settings = createSettingsStore(join(app.getPath('userData'), 'settings', dev ? 'development.json' : 'desktop.json'), platform)
  ipcMain.on(SETTINGS_CHANNELS.initial, (event) => {
    try { authorize(event); event.returnValue = settingsSnapshot() } catch { event.returnValue = null }
  })
  ipcMain.handle(SETTINGS_CHANNELS.save, (event, raw: unknown) => {
    authorize(event)
    if (typeof raw !== 'string' || raw.length > 65_536) throw new Error('设置格式无效。')
    settings.save(JSON.parse(raw))
    publishSettings()
    return settingsSnapshot()
  })
  nativeTheme.on('updated', publishSettings)
  ipcMain.handle(TRANSFER_CHANNELS.read, async (event) => {
    authorize(event)
    const owner = window
    if (!owner || transferring) return null
    transferring = true
    try {
      const chosen = await dialog.showOpenDialog(owner, { title: '导入连接配置', properties: ['openFile'], filters: [{ name: 'NovaTerminal 连接配置', extensions: ['json'] }] })
      if (chosen.canceled || !chosen.filePaths[0] || owner.isDestroyed() || owner !== window) return null
      authorize(event)
      const file = await openFile(chosen.filePaths[0], 'r')
      let raw: unknown
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > MAX_TRANSFER_BYTES) throw new Error('导入文件须为不超过 2 MiB 的 JSON 文件。')
        const buffer = Buffer.alloc(MAX_TRANSFER_BYTES + 1)
        let length = 0
        while (length < buffer.length) {
          const result = await file.read(buffer, length, buffer.length - length, null)
          if (!result.bytesRead) break
          length += result.bytesRead
        }
        if (length > MAX_TRANSFER_BYTES) throw new Error('导入文件超过 2 MiB。')
        try { raw = JSON.parse(buffer.subarray(0, length).toString('utf8')) } catch { throw new Error('导入文件不是有效的 JSON。') }
      } finally { await file.close() }
      authorize(event)
      const parsed = parseConnectionImport(raw)
      return { document: exportConnections(parsed.assets), orphaned: parsed.orphaned }
    } finally { transferring = false }
  })
  ipcMain.handle(TRANSFER_CHANNELS.write, async (event, raw: unknown) => {
    authorize(event)
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_TRANSFER_BYTES) throw new Error('导出配置超过 2 MiB。')
    const assets = parseAssetDocument(JSON.parse(raw))
    if (!assets) throw new Error('导出配置无效。')
    const text = JSON.stringify(exportConnections(assets), null, 2)
    if (Buffer.byteLength(text) > MAX_TRANSFER_BYTES) throw new Error('导出文件超过 2 MiB。')
    const owner = window
    if (!owner || transferring) return false
    transferring = true
    try {
      const chosen = await dialog.showSaveDialog(owner, { title: '导出连接配置（不含认证信息）', defaultPath: `novaterminal-connections-${new Date().toISOString().slice(0, 10)}.json`, filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (chosen.canceled || !chosen.filePath || owner.isDestroyed() || owner !== window) return false
      authorize(event)
      try { atomicWrite(chosen.filePath, text) } catch { throw new Error('导出保存失败，请检查目标目录权限和磁盘空间。') }
      return true
    } finally { transferring = false }
  })
  ipcMain.handle(LINK_CHANNEL, async (event, raw: unknown) => {
    authorize(event)
    const url = externalUrl(raw)
    if (!url) throw new Error('仅允许有效的 http/https 链接。')
    try { await shell.openExternal(url) } catch { throw new Error('无法打开系统浏览器。') }
  })
  ipcMain.handle(EXIT_CHANNELS.reply, (event, id: unknown, action: unknown) => {
    authorize(event)
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || !['ack', 'cancel', 'exit'].includes(String(action))) throw new Error('无效的退出响应。')
    if (action === 'ack' || action === 'cancel' || action === 'exit') {
      const handled = exit.reply(id, action)
      if (handled && action === 'cancel' && process.connected) process.send?.({ type: 'app:quit-cancelled' })
    }
  })
  ipcMain.handle(CLIPBOARD_CHANNELS.read, async (event) => {
    authorize(event)
    const text = await clipboard.readText()
    authorize(event)
    if (text.length > MAX_PASTE) throw new Error('粘贴超过 64 KiB，请分段粘贴。')
    return text
  })
  ipcMain.handle(CLIPBOARD_CHANNELS.write, async (event, text: unknown) => {
    authorize(event)
    if (typeof text !== 'string' || text.length > MAX_COPY) throw new Error('复制内容超过 1 MiB 上限。')
    await clipboard.writeText(text)
  })
  const csp = "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src 'none'; form-action 'none'; frame-ancestors 'none'"
  protocol.handle('app', async (request) => {
    const file = assetPath(join(__dirname, '../../dist'), request.url)
    if (!file || request.method !== 'GET') return new Response(null, { status: 403 })
    try {
      const response = await net.fetch(pathToFileURL(file).href)
      const headers = new Headers(response.headers)
      headers.set('Content-Security-Policy', csp)
      return new Response(response.body, { status: response.status, headers })
    } catch { return new Response(null, { status: 404 }) }
  })
  for (const action of ['pause', 'resume', 'retry', 'keep', 'skip'] as const) {
    ipcMain.handle(TASK_CHANNELS[action], (event, id: unknown) => transfers.action(authorize(event), id, action))
  }
  ipcMain.handle(TASK_CHANNELS.closing, (event, id: unknown) => {
    const owner = authorize(event)
    const count = transfers.list(owner).tasks.filter(task => task.sessionId === id && inProgress(task)).length
    return { count, background: count > 0 && typeof id === 'string' && transfers.canDetach(owner, id) && sessions.canDetach(owner, id) }
  })
  ipcMain.handle(TASK_CHANNELS.detach, (event, id: unknown) => {
    const owner = authorize(event)
    return typeof id === 'string' && transfers.canDetach(owner, id) && sessions.detach(owner, id)
  })
  ipcMain.handle(TASK_CHANNELS.list, event => transfers.list(authorize(event)))
  ipcMain.handle(TASK_CHANNELS.reveal, (event, id: unknown) => {
    const path = transfers.location(authorize(event), id)
    if (path) shell.showItemInFolder(path)
  })
  ipcMain.handle(TASK_CHANNELS.clear, event => transfers.clear(authorize(event)))
  ipcMain.handle(TASK_CHANNELS.cancel, (event, id: unknown) => transfers.cancel(authorize(event), id))
  let pickingSftpFile = false
  ipcMain.handle(SFTP_CHANNELS.folder, async (event, id: unknown, direction: unknown, path: unknown) => {
    const owner = authorize(event)
    const current = window
    if (!current || pickingSftpFile || typeof id !== 'string' || !remotePath(path) || (direction !== 'upload' && direction !== 'download')) throw new Error('目录传输请求无效。')
    sessions.sftpAvailable(owner, id)
    pickingSftpFile = true
    try {
      const result = await dialog.showOpenDialog(current, { title: direction === 'upload' ? '选择要上传的目录' : '选择下载位置', properties: ['openDirectory'] })
      const selected = result.filePaths[0]
      if (result.canceled || !selected || current !== window) return null
      authorize(event)
      const plan = await planDirectory(direction, selected, path, request => sessions.sftp(owner, id, request), transfers.capacity())
      authorize(event)
      if (plan.files.length > transfers.capacity()) throw new Error('传输队列已满。')
      const batch = randomUUID()
      for (const file of plan.files) transfers.submit(owner, id, direction, file.path, file.localPath, batch)
      return { count: plan.files.length, skipped: plan.skipped }
    } catch { throw new Error('目录传输未完成，请检查路径、重名、权限和 1000 项上限。已创建的目录可能保留。') }
    finally { pickingSftpFile = false }
  })
  ipcMain.handle(SFTP_CHANNELS.list, (event, id: unknown, path: unknown) => {
    const owner = authorize(event)
    if (!remotePath(path)) throw new Error('远端目录路径无效。')
    return sessions.sftp(owner, id, { operation: 'list', path })
  })
  ipcMain.handle(SFTP_CHANNELS.cancel, (event, id: unknown) => sessions.cancelSftp(authorize(event), id, undefined, true))
  ipcMain.handle(REMOTE_CHANNELS.start, (event, id: unknown, subscription: unknown, interval: unknown) => {
    const owner = authorize(event)
    sessions.monitor(owner, id, subscription, interval, data => {
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.id === owner) {
        window.webContents.send(REMOTE_CHANNELS.sample, data)
      }
    })
  })
  ipcMain.handle(REMOTE_CHANNELS.stop, (event, id: unknown, subscription: unknown) => {
    sessions.monitor(authorize(event), id, subscription, null, () => {})
  })
  ipcMain.handle(REMOTE_CHANNELS.metrics, async (event, id: unknown) => {
    const result = await sessions.remote(authorize(event), id, { operation: 'metrics' })
    if (result.kind !== 'metrics') throw new Error('远端监控数据无效。')
    return result.metrics
  })
  ipcMain.handle(REMOTE_CHANNELS.processes, async (event, id: unknown) => {
    const result = await sessions.remote(authorize(event), id, { operation: 'processes' })
    if (result.kind !== 'processes') throw new Error('远端进程数据无效。')
    return result.list
  })
  ipcMain.handle(REMOTE_CHANNELS.signal, async (event, id: unknown, pid: unknown, signal: unknown, reference: unknown) => {
    const owner = authorize(event)
    if (!validPid(pid) || pid <= 1 || !validReference(reference) || !validSignal(signal)) throw new Error('进程号或信号参数无效。')
    const result = await sessions.remote(owner, id, { operation: 'signal', pid, signal, reference })
    if (result.kind !== 'signal') throw new Error('进程终止响应无效。')
  })
  for (const operation of ['upload', 'download'] as const) ipcMain.handle(SFTP_CHANNELS[operation], async (event, id: unknown, path: unknown) => {
    const owner = authorize(event)
    sessions.sftpAvailable(owner, id)
    if (!remotePath(path)) throw new Error('远端文件路径无效。')
    const current = window
    if (!current || pickingSftpFile) throw new Error('请先完成当前文件选择。')
    pickingSftpFile = true
    try {
      let localPath: string | undefined
      if (operation === 'upload') {
        const chosen = await dialog.showOpenDialog(current, { title: '上传文件', properties: ['openFile', 'multiSelections'] })
        if (chosen.canceled) return null
        if (chosen.filePaths.length > 1) {
          authorize(event)
          if (current !== window || typeof id !== 'string' || chosen.filePaths.length > transfers.capacity()
            || chosen.filePaths.some(file => !remoteName(basename(file)))) throw new Error('文件名无效或超出队列容量。')
          const batch = randomUUID()
          const tasks = chosen.filePaths.map(file => transfers.submit(owner, id, operation, path, file, batch))
          return { taskIds: tasks.map(task => task.taskId) }
        }
        localPath = chosen.filePaths[0]
        if (!localPath || !remoteName(basename(localPath))) throw new Error('文件名不支持上传。')
      } else {
        const name = posix.basename(path)
        if (!remoteName(name)) throw new Error('远端文件名无效。')
        // Remote names are only a suggestion, never a local filesystem path.
        const suggested = name.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '')
        const chosen = await dialog.showSaveDialog(current, { title: '下载文件（请选择未存在的文件名）', defaultPath: suggested || 'download' })
        if (chosen.canceled) return null
        localPath = chosen.filePath
      }
      authorize(event)
      if (!localPath || window !== current || current.isDestroyed()) return null
      if (typeof id !== 'string') throw new Error('会话无效。')
      return transfers.submit(owner, id, operation, path, localPath)
    } finally { pickingSftpFile = false }
  })
  ipcMain.handle(DESKTOP_CHANNELS.open, (event) => sessions.open(authorize(event)))
  ipcMain.handle(DESKTOP_CHANNELS.send, (event, id: unknown, message: unknown) => sessions.send(authorize(event), id, message))
  ipcMain.handle(DESKTOP_CHANNELS.close, (event, id: unknown) => sessions.close(authorize(event), id))
  ipcMain.handle(CREDENTIAL_CHANNELS.pickPrivateKey, async (event) => {
    const owner = authorize(event)
    const current = window
    if (!current || pickingPrivateKey) return null
    const generation = pickerGeneration
    pickingPrivateKey = true
    try {
      const sshDirectory = join(homedir(), '.ssh')
      const result = await dialog.showOpenDialog(current, {
        title: '选择 SSH 私钥文件', defaultPath: existsSync(sshDirectory) ? sshDirectory : homedir(),
        properties: ['openFile', 'showHiddenFiles'],
      }).catch(() => { throw new Error('无法选择私钥文件，请重新尝试。') })
      const path = result.filePaths[0]
      if (result.canceled || !path || current.isDestroyed() || current !== window || generation !== pickerGeneration) return null
      authorize(event)
      readPrivateKeyFile(path)
      const oldest = privateKeyTokens.keys().next()
      if (privateKeyTokens.size >= 16 && !oldest.done) privateKeyTokens.delete(oldest.value)
      const token = randomUUID()
      privateKeyTokens.set(token, { path, owner })
      return { token, name: basename(path) }
    } finally { pickingPrivateKey = false }
  })
  ipcMain.handle(CREDENTIAL_CHANNELS.save, (event, id: unknown, raw: unknown) => {
    const owner = authorize(event)
    if (!credentialsRecovered) throw new Error('认证存储恢复尚未完成，请刷新后重试。')
    if (typeof raw !== 'string' || raw.length > 262_144) throw new Error('无效的 SSH 认证配置。')
    let options: unknown
    try { options = JSON.parse(raw) } catch { throw new Error('无效的 SSH 认证配置。') }
    const input = parseSshCredentialInput(options)
    if (!input || !credentialId(id)) throw new Error('无效的 SSH 认证配置。')
    if (input.auth.method === 'privateKeyFile') {
      const entry = privateKeyTokens.get(input.auth.token)
      if (!entry || entry.owner !== owner || entry.savedId) throw new Error('所选私钥文件已失效，请重新选择私钥文件。')
      readPrivateKeyFile(entry.path)
      credentialStore().save(id, { ...input, auth: { method: 'privateKeyFile', keyPath: entry.path, passphrase: input.auth.passphrase } })
      entry.savedId = id
    } else credentialStore().save(id, input)
  })
  ipcMain.handle(CREDENTIAL_CHANNELS.recover, (event, raw: unknown) => {
    authorize(event)
    // One recovery per loaded document, before any new credential can be staged.
    if (credentialsRecovered) return
    if (typeof raw !== 'string' || raw.length > MAX_ASSET_DOCUMENT_UNITS) throw new Error('资产配置无效，未清理认证信息。')
    let document: unknown
    try { document = JSON.parse(raw) } catch { throw new Error('资产配置无效，未清理认证信息。') }
    credentialStore().recover(document)
    credentialsRecovered = true
  })
  ipcMain.handle(CREDENTIAL_CHANNELS.remove, (event, ids: unknown) => {
    authorize(event)
    credentialStore().remove(ids)
    // A rolled-back record releases its selection so the same form can retry.
    for (const entry of privateKeyTokens.values()) {
      if (entry.savedId && Array.isArray(ids) && ids.includes(entry.savedId)) delete entry.savedId
    }
  })
  ipcMain.handle(DIRECTORY_CHANNEL, async (event) => {
    authorize(event)
    const owner = window
    if (!owner || pickingDirectory) return null
    pickingDirectory = true
    try {
      const result = await dialog.showOpenDialog(owner, { title: '添加本地连接', properties: ['openDirectory'] })
      if (result.canceled || owner.isDestroyed() || window !== owner) return null
      authorize(event)
      return parseLocalDirectory(result.filePaths[0])
    } finally { pickingDirectory = false }
  })
  ipcMain.handle(WINDOW_CHANNELS.state, (event) => {
    authorize(event)
    return { maximized: window?.isMaximized() ?? false }
  })
  ipcMain.handle(WINDOW_CHANNELS.action, (event, raw: unknown) => {
    authorize(event)
    const action = windowAction(raw)
    if (!action) throw new Error('Invalid window action')
    if (window && !window.isDestroyed()) {
      if (action === 'minimize') window.minimize()
      else if (action === 'toggle-maximize') {
        if (window.isMaximized()) window.unmaximize()
        else window.maximize()
      } else window.close()
    }
  })
  await createWindow()
  app.on('activate', () => { if (!window) void createWindow() })
}).catch(() => { console.error('NovaTerminal 桌面启动失败。'); app.quit() })
app.on('before-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  requestExit()
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
process.on('message', (message: unknown) => {
  if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'app:quit') app.quit()
})
process.once('disconnect', () => app.quit())
