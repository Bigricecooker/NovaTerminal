export const TASK_CHANNELS = { keep: 'tasks:keep', skip: 'tasks:skip', reveal: 'tasks:reveal', pause: 'tasks:pause', resume: 'tasks:resume', retry: 'tasks:retry', detach: 'tasks:detach', closing: 'tasks:closing', list: 'tasks:list', change: 'tasks:change', cancel: 'tasks:cancel', clear: 'tasks:clear' } as const

export type Transfer = {
  batchId?: string; id: string; sessionId: string; host: string; name: string; direction: 'upload' | 'download'
  state: 'skipped' | 'conflict' | 'uncertain' | 'publishing' | 'paused' | 'pausing' | 'waiting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  transferred: number; total: number | null; speed: number; sequence: number; error?: string
}
export type TaskSnapshot = { warning?: string; version: number; tasks: Transfer[] }
export type TasksApi = {
  keep: (id: string) => Promise<void>
  skip: (id: string) => Promise<void>
  reveal: (id: string) => Promise<void>
  pause: (id: string) => Promise<void>
  resume: (id: string) => Promise<void>
  retry: (id: string) => Promise<void>
  closing: (sessionId: string) => Promise<{ count: number; background: boolean }>
  detach: (sessionId: string) => Promise<boolean>
  list: () => Promise<TaskSnapshot>
  onChange: (callback: (event: TaskSnapshot) => void) => () => void
  cancel: (id: string) => Promise<void>
  clear: () => Promise<void>
}
export function inProgress(task: Transfer) {
  return task.state === 'publishing' || task.state === 'pausing' || task.state === 'waiting' || task.state === 'running'
}
