export const TASK_CHANNELS = { detach: 'tasks:detach', closing: 'tasks:closing', list: 'tasks:list', change: 'tasks:change', cancel: 'tasks:cancel', clear: 'tasks:clear' } as const

export type Transfer = {
  id: string; sessionId: string; host: string; name: string; direction: 'upload' | 'download'
  state: 'waiting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  transferred: number; total: number | null; speed: number; sequence: number; error?: string
}
export type TaskSnapshot = { version: number; tasks: Transfer[] }
export type TasksApi = {
  closing: (sessionId: string) => Promise<{ count: number; background: boolean }>
  detach: (sessionId: string) => Promise<boolean>
  list: () => Promise<TaskSnapshot>
  onChange: (callback: (event: TaskSnapshot) => void) => () => void
  cancel: (id: string) => Promise<void>
  clear: () => Promise<void>
}
export function inProgress(task: Transfer) {
  return task.state === 'waiting' || task.state === 'running'
}
