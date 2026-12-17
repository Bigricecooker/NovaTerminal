import type { ServerMessage, SshCredentialInput } from './terminal-protocol.ts'
import type { DesktopMessage } from './terminal-input.ts'
import type { Settings, SettingsSnapshot } from './settings.ts'
import type { DesktopSftpApi } from './sftp.ts'
import type { DesktopRemoteApi } from './remote-ops.ts'
import type { ConnectionExport } from './connection-transfer.ts'

export const SETTINGS_CHANNELS = { initial: 'settings:initial', save: 'settings:save', event: 'settings:event' } as const
export type DesktopSettingsApi = {
  initial: SettingsSnapshot
  save: (values: Settings) => Promise<SettingsSnapshot>
  onChange: (listener: (snapshot: SettingsSnapshot) => void) => () => void
}
export const CLIPBOARD_CHANNELS = { read: 'clipboard:read', write: 'clipboard:write' } as const
export type DesktopClipboardApi = { read: () => Promise<string>; write: (text: string) => Promise<void> }
export const LINK_CHANNEL = 'link:open'
export type DesktopLinkApi = { open: (url: string) => Promise<void> }
export const TRANSFER_CHANNELS = { read: 'connections:read', write: 'connections:write' } as const
export type DesktopTransferApi = { read: () => Promise<{ document: ConnectionExport; orphaned: number } | null>; write: (document: string) => Promise<boolean> }
export const EXIT_CHANNELS = { request: 'exit:request', reply: 'exit:reply' } as const
export type DesktopExitApi = {
  onRequest: (listener: (id: number) => void) => () => void
  reply: (id: number, action: 'ack' | 'cancel' | 'exit') => Promise<void>
}

export type DesktopEvent = { id: string; message: ServerMessage } | { id: string; closed: true }

export type DesktopTerminalApi = {
  open: () => Promise<string>
  send: (id: string, message: DesktopMessage) => Promise<boolean>
  close: (id: string) => Promise<void>
  onEvent: (listener: (event: DesktopEvent) => void) => () => void
}

export const DESKTOP_CHANNELS = {
  open: 'terminal:open', send: 'terminal:send', close: 'terminal:close', event: 'terminal:event',
} as const

export type WindowAction = 'minimize' | 'toggle-maximize' | 'close'
export type WindowState = { maximized: boolean }
export type DesktopWindowApi = {
  minimize: () => Promise<void>
  toggleMaximize: () => Promise<void>
  close: () => Promise<void>
  getState: () => Promise<WindowState>
  onState: (listener: (state: WindowState) => void) => () => void
}
export const WINDOW_CHANNELS = { action: 'window:action', state: 'window:state', event: 'window:event' } as const

export const DIRECTORY_CHANNEL = 'directory:pick'
export type DesktopDirectoryApi = { pick: () => Promise<string | null> }
export const CREDENTIAL_CHANNELS = { pickPrivateKey: 'credential:pick-private-key', save: 'credential:save', remove: 'credential:remove', recover: 'credential:recover' } as const
export type PrivateKeySelection = { token: string; name: string }
export type DesktopCredentialApi = { pickPrivateKey: () => Promise<PrivateKeySelection | null>; save: (assetId: string, options: SshCredentialInput) => Promise<void>; remove: (assetIds: string[]) => Promise<void>; recover: (document: string) => Promise<void> }

export function publicErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : ''
  // Known validation messages are localized; filesystem / IPC details stay out of the UI.
  return /^(?:[\u4e00-\u9fff]|(?:SSH|SFTP|Shell)\s*[\u4e00-\u9fff])/.test(message) ? message : fallback
}

declare global {
  interface Window { novaTransfers?: import('./transfers.ts').TasksApi; novaRemote?: DesktopRemoteApi; novaSftp?: DesktopSftpApi; novaConnections?: DesktopTransferApi; novaLinks?: DesktopLinkApi; novaExit?: DesktopExitApi; novaClipboard?: DesktopClipboardApi; novaSettings?: DesktopSettingsApi; novaTerminal?: DesktopTerminalApi; novaWindow?: DesktopWindowApi; novaDirectories?: DesktopDirectoryApi; novaCredentials?: DesktopCredentialApi }
}
