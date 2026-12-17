import type { Client } from 'ssh2'
import { createSftpOperations } from '../sftp.ts'
import type { SftpEvent, SftpRequest } from '../../shared/sftp.ts'
import type { HostIdentity } from './connection.ts'

export type FileIdentity = { type: 'file-identity'; identity: HostIdentity }

export function createFileChannels(client: Client, send: (event: SftpEvent) => void) {
  const operations = new Map<string, ReturnType<typeof createSftpOperations>>()
  return {
    request(request: SftpRequest) {
      if (operations.size >= 5 || operations.has(request.requestId)) {
        send({ type: 'sftp-result', requestId: request.requestId, error: '文件通道已满。' })
        return
      }
      const operation = createSftpOperations(client, event => {
        if (event.type === 'sftp-result') operations.delete(event.requestId)
        send(event)
      })
      operations.set(request.requestId, operation)
      operation.request(request)
    },
    pause(id: string) { operations.get(id)?.pause() },
    cancel(id: string) { operations.get(id)?.cancel() },
    async close() { await Promise.all([...operations.values()].map(operation => operation.close())) },
  }
}
