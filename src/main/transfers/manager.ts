import type { Settings } from '../../shared/settings.ts'
import { randomUUID } from 'node:crypto'
import { basename, posix } from 'node:path'
import { publicErrorMessage } from '../../shared/desktop-api.ts'
import { inProgress, type Transfer, type TaskSnapshot } from '../../shared/transfers.ts'
import type { SftpProgress } from '../../shared/sftp.ts'
import type { createDesktopSessions } from '../sessions.ts'

type Job = { started: boolean; path: string; localPath: string; owner: number; task: Transfer; samples: { time: number; bytes: number }[] }
type Sessions = Pick<ReturnType<typeof createDesktopSessions>, 'sftp' | 'cancelSftp' | 'sftpAvailable'>

export function createTransfers(sessions: Sessions, publish: (owner: number, event: TaskSnapshot) => void, settings: () => Settings) {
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
    job.started = false
    queueMicrotask(schedule)
    notify(job.owner)
  }
  let previous = ''
  function schedule() {
    const limits = settings()
    const work = [...jobs.values()].filter(job => inProgress(job.task))
    const active = work.filter(job => job.started)
    const hosts = [...new Set(work.map(job => job.task.host))]
    const offset = hosts.indexOf(previous) + 1
    const order = [...hosts.slice(offset), ...hosts.slice(0, offset)]
    while (active.length < limits.globalTransfers) {
      const choice = order.find(host => active.filter(job => job.task.host === host).length < limits.serverTransfers
        && work.some(job => !job.started && job.task.host === host))
      if (!choice) break
      const job = work.find(job => !job.started && job.task.host === choice)
      if (!job) break
      previous = choice
      order.push(...order.splice(0, order.indexOf(choice) + 1))
      job.started = true
      active.push(job)
      const { task, owner, path, localPath } = job
      const limit = task.direction === 'upload' ? limits.uploadLimit : limits.downloadLimit
      const failed = (error: unknown) => {
        const reason = publicErrorMessage(error, '文件传输中断，请核对文件状态。')
        finish(job, reason === '已取消文件操作。' ? 'cancelled' : /会话已关闭|中断|断开/.test(reason) ? 'interrupted' : 'failed', reason)
      }
      try {
        void sessions.sftp(owner, task.sessionId, { operation: task.direction, path, localPath, limit }, task.id)
          .then(() => finish(job, 'completed'), failed)
      } catch (error) { failed(error); return }
    }
  }
  return {
    list,
    canDetach(owner: number, sessionId: string) {
      return ![...jobs.values()].some(job => job.owner === owner && job.task.sessionId === sessionId && inProgress(job.task) && !job.started)
    },
    submit(owner: number, sessionId: string, direction: Transfer['direction'], path: string, localPath: string) {
      const host = sessions.sftpAvailable(owner, sessionId)
      if (jobs.size >= 1000) throw new Error('传输记录已满，请先清除已结束记录。')
      const id = randomUUID()
      const task: Transfer = {
        id, sessionId, host, direction, name: direction === 'upload' ? basename(localPath) : posix.basename(path),
        state: 'waiting', sequence: 1, transferred: 0, total: null, speed: 0,
      }
      jobs.set(id, { task, owner, samples: [], started: false, path, localPath })
      notify(owner)
      schedule()
      return { taskId: id }
    },
    progress(owner: number, event: SftpProgress) {
      const job = [...jobs.values()].find(job => job.owner === owner && job.task.sessionId === event.id && job.task.id === event.taskId && inProgress(job.task))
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
      if (!job || job.owner !== owner || !inProgress(job.task)) return
      if (job.started) sessions.cancelSftp(owner, job.task.sessionId, job.task.id)
      else finish(job, 'cancelled', '已取消文件操作。')
    },
    clear(owner: number, all = false) {
      for (const [id, job] of jobs) if (job.owner === owner && (all || !inProgress(job.task))) jobs.delete(id)
      if (!all) notify(owner)
    },
  }
}
