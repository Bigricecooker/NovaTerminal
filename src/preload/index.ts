import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { DESKTOP_CHANNELS, WINDOW_CHANNELS, DIRECTORY_CHANNEL, CREDENTIAL_CHANNELS, publicErrorMessage, type DesktopCredentialApi, type DesktopDirectoryApi, type DesktopEvent, type DesktopTerminalApi, type DesktopWindowApi, type WindowState } from '../shared/desktop-api.ts'
import { MAX_ASSET_DOCUMENT_UNITS } from '../shared/assets.ts'
import { MAX_TRANSFER_BYTES } from '../shared/connection-transfer.ts'
import { parseDesktopMessage } from '../shared/terminal-input.ts'
import { SETTINGS_CHANNELS, type DesktopSettingsApi } from '../shared/desktop-api.ts'
import type { SettingsSnapshot } from '../shared/settings.ts'
import { CLIPBOARD_CHANNELS, type DesktopClipboardApi } from '../shared/desktop-api.ts'
import { MAX_COPY } from '../shared/terminal-interactions.ts'
import { EXIT_CHANNELS, type DesktopExitApi } from '../shared/desktop-api.ts'
import { LINK_CHANNEL, type DesktopLinkApi } from '../shared/desktop-api.ts'
import { TRANSFER_CHANNELS, type DesktopTransferApi } from '../shared/desktop-api.ts'
import { SFTP_CHANNELS, remotePath, type DesktopSftpApi, type SftpProgress } from '../shared/sftp.ts'
import { REMOTE_CHANNELS, validPid, validReference, validSignal, type MonitorEvent, type DesktopRemoteApi } from '../shared/remote-ops.ts'

function publicFailure(error: unknown, fallback: string): never {
  throw new Error(publicErrorMessage(error, fallback))
}
import { TASK_CHANNELS, type TasksApi, type TaskSnapshot } from '../shared/transfers.ts'

const tasks: TasksApi = {
  keep: id => ipcRenderer.invoke(TASK_CHANNELS.keep, id),
  skip: id => ipcRenderer.invoke(TASK_CHANNELS.skip, id),
  reveal: id => ipcRenderer.invoke(TASK_CHANNELS.reveal, id),
  pause: id => ipcRenderer.invoke(TASK_CHANNELS.pause, id),
  resume: id => ipcRenderer.invoke(TASK_CHANNELS.resume, id),
  retry: id => ipcRenderer.invoke(TASK_CHANNELS.retry, id),
  closing: id => ipcRenderer.invoke(TASK_CHANNELS.closing, id),
  detach: id => ipcRenderer.invoke(TASK_CHANNELS.detach, id),
  list: () => ipcRenderer.invoke(TASK_CHANNELS.list),
  clear: () => ipcRenderer.invoke(TASK_CHANNELS.clear),
  cancel: (id) => ipcRenderer.invoke(TASK_CHANNELS.cancel, id),
  onChange: (listener) => {
    const handler = (_event: IpcRendererEvent, snapshot: TaskSnapshot) => listener(snapshot)
    ipcRenderer.on(TASK_CHANNELS.change, handler)
    return () => { ipcRenderer.removeListener(TASK_CHANNELS.change, handler) }
  },
}
contextBridge.exposeInMainWorld('novaTransfers', tasks)

const sftpApi: DesktopSftpApi = {
  folder: (id, direction, path) => ipcRenderer.invoke(SFTP_CHANNELS.folder, id, direction, path).catch((error: unknown) => publicFailure(error, '目录传输失败。')),
  list: (id, path) => remotePath(path) ? ipcRenderer.invoke(SFTP_CHANNELS.list, id, path).catch((error: unknown) => publicFailure(error, '无法读取远端目录。')) : Promise.reject(new Error('远端目录路径无效。')),
  upload: (id, path) => remotePath(path) ? ipcRenderer.invoke(SFTP_CHANNELS.upload, id, path).catch((error: unknown) => publicFailure(error, '上传失败，请检查权限和目标文件。')) : Promise.reject(new Error('远端目录路径无效。')),
  download: (id, path) => remotePath(path) ? ipcRenderer.invoke(SFTP_CHANNELS.download, id, path).catch((error: unknown) => publicFailure(error, '下载失败，请检查权限和目标文件。')) : Promise.reject(new Error('远端文件路径无效。')),
  cancel: (id) => ipcRenderer.invoke(SFTP_CHANNELS.cancel, id).catch((error: unknown) => publicFailure(error, '无法取消文件操作。')),
  onProgress: (listener) => {
    const handler = (_event: IpcRendererEvent, event: SftpProgress) => listener(event)
    ipcRenderer.on(SFTP_CHANNELS.progress, handler)
    return () => { ipcRenderer.removeListener(SFTP_CHANNELS.progress, handler) }
  },
}
contextBridge.exposeInMainWorld('novaSftp', sftpApi)

const remoteApi: DesktopRemoteApi = {
  startMonitor: (id, subscription, interval) => ipcRenderer.invoke(REMOTE_CHANNELS.start, id, subscription, interval),
  stopMonitor: (id, subscription) => ipcRenderer.invoke(REMOTE_CHANNELS.stop, id, subscription),
  onMetrics: receive => {
    const handler = (_event: IpcRendererEvent, event: MonitorEvent) => receive(event)
    ipcRenderer.on(REMOTE_CHANNELS.sample, handler)
    return () => { ipcRenderer.removeListener(REMOTE_CHANNELS.sample, handler) }
  },
  metrics: (id) => ipcRenderer.invoke(REMOTE_CHANNELS.metrics, id).catch((error: unknown) => publicFailure(error, '无法获取远端系统监控数据。')),
  processes: (id) => ipcRenderer.invoke(REMOTE_CHANNELS.processes, id).catch((error: unknown) => publicFailure(error, '无法获取远端进程列表。')),
  signalProcess: (id, pid, signal, reference) => validPid(pid) && pid > 1 && validReference(reference) && validSignal(signal)
    ? ipcRenderer.invoke(REMOTE_CHANNELS.signal, id, pid, signal, reference).catch((error: unknown) => publicFailure(error, '发送进程终止信号失败。'))
    : Promise.reject(new Error('进程号或信号参数无效。')),
}
contextBridge.exposeInMainWorld('novaRemote', remoteApi)

const transferApi: DesktopTransferApi = {
  read: () => ipcRenderer.invoke(TRANSFER_CHANNELS.read).catch((error: unknown) => publicFailure(error, '无法读取连接配置文件，请检查文件权限后重试。')),
  write: (document) => typeof document === 'string' && document.length <= MAX_TRANSFER_BYTES
    ? ipcRenderer.invoke(TRANSFER_CHANNELS.write, document).catch((error: unknown) => publicFailure(error, '连接配置导出失败，请重试。')) : Promise.reject(new Error('导出配置过大。')),
}
contextBridge.exposeInMainWorld('novaConnections', transferApi)

const linksApi: DesktopLinkApi = { open: (url) => ipcRenderer.invoke(LINK_CHANNEL, url) }
contextBridge.exposeInMainWorld('novaLinks', linksApi)

const exitApi: DesktopExitApi = {
  reply: (id, action) => ipcRenderer.invoke(EXIT_CHANNELS.reply, id, action),
  onRequest: (listener) => {
    const handler = (_event: IpcRendererEvent, id: number) => listener(id)
    ipcRenderer.on(EXIT_CHANNELS.request, handler)
    return () => { ipcRenderer.removeListener(EXIT_CHANNELS.request, handler) }
  },
}
contextBridge.exposeInMainWorld('novaExit', exitApi)

const clipboardApi: DesktopClipboardApi = {
  read: () => ipcRenderer.invoke(CLIPBOARD_CHANNELS.read),
  write: (text) => typeof text === 'string' && text.length <= MAX_COPY
    ? ipcRenderer.invoke(CLIPBOARD_CHANNELS.write, text) : Promise.reject(new Error('复制内容超过上限。')),
}
contextBridge.exposeInMainWorld('novaClipboard', clipboardApi)

const settingsApi: DesktopSettingsApi = {
  initial: ipcRenderer.sendSync(SETTINGS_CHANNELS.initial),
  save: (values) => ipcRenderer.invoke(SETTINGS_CHANNELS.save, JSON.stringify(values)).catch((error: unknown) => publicFailure(error, '设置保存失败，请重试。')),
  onChange: (listener) => {
    const handler = (_event: IpcRendererEvent, snapshot: SettingsSnapshot) => listener(snapshot)
    ipcRenderer.on(SETTINGS_CHANNELS.event, handler)
    return () => { ipcRenderer.removeListener(SETTINGS_CHANNELS.event, handler) }
  },
}
contextBridge.exposeInMainWorld('novaSettings', settingsApi)

const pending = new Map<string, number>()
const api: DesktopTerminalApi = {
  open: () => ipcRenderer.invoke(DESKTOP_CHANNELS.open),
  send: async (id, message) => {
    const raw = JSON.stringify(message)
    const size = raw.length
    const total = (pending.get(id) ?? 0) + size
    if (total > 262_144 || !parseDesktopMessage(raw)) throw new Error('Terminal input limit exceeded')
    pending.set(id, total)
    try { return await ipcRenderer.invoke(DESKTOP_CHANNELS.send, id, raw) }
    finally {
      const remaining = (pending.get(id) ?? 0) - size
      if (remaining > 0) pending.set(id, remaining)
      else pending.delete(id)
    }
  },
  close: (id) => ipcRenderer.invoke(DESKTOP_CHANNELS.close, id),
  onEvent: (listener) => {
    const handler = (_event: IpcRendererEvent, value: DesktopEvent) => listener(value)
    ipcRenderer.on(DESKTOP_CHANNELS.event, handler)
    return () => { ipcRenderer.removeListener(DESKTOP_CHANNELS.event, handler) }
  },
}
contextBridge.exposeInMainWorld('novaTerminal', api)
const windowApi: DesktopWindowApi = {
  minimize: () => ipcRenderer.invoke(WINDOW_CHANNELS.action, 'minimize'),
  toggleMaximize: () => ipcRenderer.invoke(WINDOW_CHANNELS.action, 'toggle-maximize'),
  close: () => ipcRenderer.invoke(WINDOW_CHANNELS.action, 'close'),
  getState: () => ipcRenderer.invoke(WINDOW_CHANNELS.state),
  onState: (listener) => {
    const handler = (_event: IpcRendererEvent, state: WindowState) => listener(state)
    ipcRenderer.on(WINDOW_CHANNELS.event, handler)
    return () => { ipcRenderer.removeListener(WINDOW_CHANNELS.event, handler) }
  },
}
contextBridge.exposeInMainWorld('novaWindow', windowApi)
const directoryApi: DesktopDirectoryApi = { pick: () => ipcRenderer.invoke(DIRECTORY_CHANNEL) }
contextBridge.exposeInMainWorld('novaDirectories', directoryApi)
const credentialApi: DesktopCredentialApi = {
  pickPrivateKey: () => ipcRenderer.invoke(CREDENTIAL_CHANNELS.pickPrivateKey)
    .catch((error: unknown) => publicFailure(error, '无法选择私钥文件，请确认文件存在且有读取权限。')),
  recover: (document) => typeof document === 'string' && document.length <= MAX_ASSET_DOCUMENT_UNITS
    ? ipcRenderer.invoke(CREDENTIAL_CHANNELS.recover, document).catch((error: unknown) => publicFailure(error, '认证存储恢复失败，请检查本机存储权限后刷新。'))
    : Promise.reject(new Error('资产配置无效，未清理认证信息。')),
  save: (id, options) => {
    const raw = JSON.stringify(options)
    if (raw.length > 262_144) return Promise.reject(new Error('SSH credential size limit exceeded'))
    return ipcRenderer.invoke(CREDENTIAL_CHANNELS.save, id, raw)
      .catch((error: unknown) => publicFailure(error, '无法安全保存 SSH 认证信息，请检查系统密钥库和本机存储。'))
  },
  remove: (ids) => ipcRenderer.invoke(CREDENTIAL_CHANNELS.remove, ids),
}
contextBridge.exposeInMainWorld('novaCredentials', credentialApi)
