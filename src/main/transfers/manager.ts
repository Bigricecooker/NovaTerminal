import { readRecovery, writeRecovery, type Recovery } from './recovery.ts'
import type { Settings } from '../../shared/settings.ts'
import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, posix } from 'node:path'
import { publicErrorMessage } from '../../shared/desktop-api.ts'
import { inProgress, type Transfer, type TaskSnapshot } from '../../shared/transfers.ts'
import type { Checkpoint, SftpProgress } from '../../shared/sftp.ts'
import type { createDesktopSessions } from '../sessions.ts'

type Job = { discard?: boolean; alternate?: string; target: string | undefined; recovered?: boolean; checkpoint?: Checkpoint; started: boolean; path: string; localPath: string; owner: number; task: Transfer; samples: { time: number; bytes: number }[] }
type Sessions = Pick<ReturnType<typeof createDesktopSessions>, 'target' | 'matching' | 'sftp' | 'pauseSftp' | 'cancelSftp' | 'sftpAvailable'>

export function createTransfers(sessions: Sessions, publish: (owner: number, event: TaskSnapshot) => void, settings: () => Settings,
  recoveryPath: () => string, reauthorize: (direction: Transfer['direction'], localPath: string) => Promise<boolean>) {
  const jobs = new Map<string, Job>()
  let version = 0
  let writable = true
  function persist() {
    if (!writable) return
    const records: Recovery[] = []
    for (const { task, target, checkpoint, path, localPath, alternate } of jobs.values()) {
      if (!target || !checkpoint || task.state === 'completed' || task.state === 'cancelled') continue
      records.push({
        ...(alternate ? { alternate } : {}), ...(task.batchId ? { batchId: task.batchId } : {}),
        id: task.id, host: task.host, target, direction: task.direction, localPath, path, checkpoint,
        publishing: task.state === 'publishing' || task.state === 'uncertain' })
    }
    try { writeRecovery(recoveryPath(), records) } catch { writable = false }
  }
  function restore(owner: number) {
    try {
      for (const entry of readRecovery(recoveryPath())) {
        const { id, direction, path, localPath, checkpoint, target } = entry
        const task: Transfer = {
          ...(entry.batchId ? { batchId: entry.batchId } : {}), id, direction, sessionId: '', host: entry.host, sequence: 1, speed: 0,
          name: direction === 'upload' ? entry.alternate ?? basename(localPath) : posix.basename(path),
          state: entry.publishing ? 'uncertain' : 'interrupted', transferred: checkpoint.offset, total: checkpoint.total,
        }
        jobs.set(id, { ...(entry.alternate ? { alternate: entry.alternate } : {}), task, owner, target, path, localPath, checkpoint, recovered: true, started: false, samples: [] })
      }
    } catch { writable = false }
  }
  const list = (owner: number): TaskSnapshot => ({
    version, warning: writable ? '' : '恢复记录不可用，本次任务无法保证重启后恢复。', tasks: [...jobs.values()].filter(job => job.owner === owner).map(job => ({ ...job.task })),
  })
  const scheduled = new Set<number>()
  function notify(owner: number) {
    version++
    if (scheduled.has(owner)) return
    scheduled.add(owner)
    queueMicrotask(() => { scheduled.delete(owner); publish(owner, list(owner)) })
  }
  function finish(job: Job, state: Transfer['state'], error?: string) {
    if (jobs.get(job.task.id) !== job || !inProgress(job.task)) return
    if (job.task.state === 'publishing' && state !== 'completed' && !error?.includes('已存在')) {
      state = 'uncertain'
      error = '发布结果待核对，请检查目标文件。'
    }
    if (state === 'interrupted' && !job.checkpoint) state = 'failed'
    if (state === 'interrupted') job.recovered = true
    if (state === 'failed' && !error?.includes('已停止续传')) delete job.checkpoint
    Object.assign(job.task, { state, error, speed: 0 })
    job.task.sequence++
    persist()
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
        const state = reason.includes('已存在') ? 'conflict'
          : reason === '已取消文件操作。' ? 'cancelled'
          : /会话已关闭|中断|断开|通道已关闭|通道异常|操作超时/.test(reason) ? 'interrupted' : 'failed'
        finish(job, state, reason)
      }
      try {
        void sessions.sftp(owner, task.sessionId, {
          operation: task.direction, path, localPath, limit, strict: !!task.batchId, managed: !!job.target,
          ...(job.discard ? { discard: true } : {}),
          ...(job.alternate ? { alternate: job.alternate } : {}),
          ...(job.checkpoint ? { resume: job.checkpoint, recover: !!job.recovered } : {}),
        }, task.id)
          .then(result => {
            if (result.kind === 'paused') {
              job.checkpoint = result.checkpoint
              task.transferred = result.checkpoint.offset
              finish(job, 'paused')
            } else finish(job, 'completed')
          }, failed)
      } catch (error) { failed(error); return }
    }
  }
  return {
    list, restore,
    location(owner: number, id: unknown) {
      const job = typeof id === 'string' && jobs.get(id)
      if (job && job.owner === owner && job.task.state === 'completed') return job.localPath
      return undefined
    },
    capacity: () => 1000 - jobs.size,
    canDetach(owner: number, sessionId: string) {
      return ![...jobs.values()].some(job => job.owner === owner && job.task.sessionId === sessionId && inProgress(job.task) && !job.started)
    },
    submit(owner: number, sessionId: string, direction: Transfer['direction'], path: string, localPath: string, batchId?: string) {
      const host = sessions.sftpAvailable(owner, sessionId)
      if (jobs.size >= 1000) throw new Error('传输记录已满，请先清除已结束记录。')
      const id = randomUUID()
      const task: Transfer = {
        ...(batchId ? { batchId } : {}), id, sessionId, host, direction, name: direction === 'upload' ? basename(localPath) : posix.basename(path),
        state: 'waiting', sequence: 1, transferred: 0, total: null, speed: 0,
      }
      jobs.set(id, { task, owner, target: sessions.target(owner, sessionId), samples: [], started: false, path, localPath })
      notify(owner)
      schedule()
      return { taskId: id }
    },
    progress(owner: number, event: SftpProgress, checkpoint?: Checkpoint, publishing?: boolean) {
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
      if (publishing) task.state = 'publishing'
      else if (task.state !== 'pausing' && task.state !== 'publishing') task.state = 'running'
      if (checkpoint) job.checkpoint = checkpoint
      if (checkpoint || publishing) persist()
      task.total = event.total
      task.transferred = event.transferred
      task.sequence++
      notify(owner)
    },
    async action(owner: number, id: unknown, action: 'pause' | 'resume' | 'retry' | 'keep' | 'skip') {
      const job = typeof id === 'string' && jobs.get(id)
      if (!job || job.owner !== owner) return
      const { task } = job
      if (action === 'skip' && task.state === 'conflict') {
        task.state = 'skipped'
        delete task.error
      } else if (action === 'keep' && task.state === 'conflict' && !job.checkpoint) {
        const extension = extname(task.name)
        task.name = basename(task.name, extension) + '-' + randomUUID().slice(0, 8) + extension
        if (task.direction === 'upload') job.alternate = task.name
        else job.localPath = join(dirname(job.localPath), task.name)
        task.state = 'waiting'
        delete task.error
        schedule()
      } else if (action === 'pause' && task.state === 'running') {
        sessions.pauseSftp(owner, task.sessionId, task.id)
        task.state = 'pausing'
      } else if ((action === 'resume' && (task.state === 'paused' || task.state === 'interrupted')) || (action === 'retry' && task.state === 'failed')) {
        if (job.target) {
          const matched = sessions.matching(owner, job.target, task.sessionId)
          if (!matched) throw new Error('请先重新连接原主机。')
          if (job.recovered || matched !== task.sessionId) {
            const sequence = task.sequence
            if (!await reauthorize(task.direction, job.localPath) || sequence !== task.sequence || !jobs.has(task.id)) return
            task.sessionId = matched
          }
        }
        sessions.sftpAvailable(owner, task.sessionId)
        task.state = 'waiting'
        delete task.error
        schedule()
      } else return
      task.sequence++
      notify(owner)
    },
    cancel(owner: number, id: unknown) {
      const job = typeof id === 'string' && jobs.get(id)
      if (!job || job.owner !== owner) return
      if (job.task.state === 'paused') {
        if (job.target && sessions.matching(owner, job.target, job.task.sessionId) !== job.task.sessionId) {
          job.task.state = 'interrupted'
          job.recovered = true
          job.task.error = '原会话已关闭，请重新连接后核对临时文件。'
          notify(owner)
          return
        }
        job.discard = true
        job.task.state = 'waiting'
        schedule()
        return
      }
      if (!inProgress(job.task)) return
      if (job.task.state === 'publishing') return
      if (job.started) sessions.cancelSftp(owner, job.task.sessionId, job.task.id)
      else finish(job, 'cancelled', '已取消文件操作。')
    },
    clear(owner: number, all = false) {
      for (const [id, job] of jobs) if (job.owner === owner && (all || (!inProgress(job.task) && job.task.state !== 'paused'))) jobs.delete(id)
      if (!all) { persist(); notify(owner) }
    },
  }
}
