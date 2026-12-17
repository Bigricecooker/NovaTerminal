import { randomUUID } from 'node:crypto'
import { basename, posix } from 'node:path'
import { publicErrorMessage } from '../../shared/desktop-api.ts'
import { inProgress, type Transfer, type TaskSnapshot } from '../../shared/transfers.ts'
import type { SftpProgress } from '../../shared/sftp.ts'
import type { createDesktopSessions } from '../sessions.ts'

type Job = { owner: number; task: Transfer; samples: { time: number; bytes: number }[] }
type Sessions = Pick<ReturnType<typeof createDesktopSessions>, 'sftp' | 'cancelSftp' | 'sftpAvailable'>

export function createTransfers(sessions: Sessions, publish: (owner: number, event: TaskSnapshot) => void) {
  const jobs = new Map<string, Job>()
  let version = 0
  const list = (owner: number): TaskSnapshot => ({
    version, tasks: [...jobs.values()].filter(job => job.owner === owner).map(job => ({ ...job.task })),
  })
  function notify(owner: number) {
    version++
    publish(owner, list(owner))
  }
  function finish(job: Job, state: Transfer['state'], error?: string) {
    if (!jobs.has(job.task.id) || !inProgress(job.task)) return
    Object.assign(job.task, { state, error, speed: 0 })
    job.task.sequence++
    job.samples = []
    notify(job.owner)
  }
  return {
    list,
    submit(owner: number, sessionId: string, direction: Transfer['direction'], path: string, localPath: string) {
      const host = sessions.sftpAvailable(owner, sessionId)
      if (jobs.size >= 1000) throw new Error('传输记录已满，请先清除已结束记录。')
      const id = randomUUID()
      const task: Transfer = {
        id, sessionId, host, direction, name: direction === 'upload' ? basename(localPath) : posix.basename(path),
        state: 'waiting', sequence: 1, transferred: 0, total: null, speed: 0,
      }
      const job: Job = { task, owner, samples: [] }
      const result = sessions.sftp(owner, sessionId, { operation: direction, path, localPath })
      jobs.set(id, job)
      notify(owner)
      void result.then(() => finish(job, 'completed'), (error: unknown) => {
        const reason = publicErrorMessage(error, '文件传输失败。')
        finish(job, reason === '已取消文件操作。' ? 'cancelled' : reason.includes('会话已关闭') ? 'interrupted' : 'failed', reason)
      })
      return { taskId: id }
    },
    progress(owner: number, event: SftpProgress) {
      const job = [...jobs.values()].find(job => job.owner === owner && job.task.sessionId === event.id && inProgress(job.task))
      if (!job) return
      const { task, samples } = job
      const time = performance.now()
      samples.push({ time, bytes: event.transferred })
      while (samples.length > 2 && samples[1] && samples[1].time < time - 3000) samples.shift()
      const first = samples[0]
      if (!first) return
      const elapsed = time - first.time
      task.speed = elapsed > 0 ? Math.round((event.transferred - first.bytes) * 1000 / elapsed) : 0
      task.state = 'running'
      task.total = event.total
      task.transferred = event.transferred
      task.sequence++
      notify(owner)
    },
    cancel(owner: number, id: unknown) {
      const job = typeof id === 'string' && jobs.get(id)
      if (job && job.owner === owner && inProgress(job.task)) sessions.cancelSftp(owner, job.task.sessionId)
    },
    clear(owner: number, all = false) {
      for (const [id, job] of jobs) if (job.owner === owner && (all || !inProgress(job.task))) jobs.delete(id)
      if (!all) notify(owner)
    },
  }
}
