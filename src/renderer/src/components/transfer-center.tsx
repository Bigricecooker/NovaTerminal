import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { formatFileSize } from '@shared/sftp'
import { inProgress, type TaskSnapshot, type Transfer } from '@shared/transfers'

const labels = { skipped: '已跳过', conflict: '重名', publishing: '发布中', uncertain: '结果待核对', paused: '已暂停', pausing: '暂停中', waiting: '准备中', running: '传输中', completed: '完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }

export function TransferCenter() {
  const [snapshot, setSnapshot] = useState<TaskSnapshot>({ version: -1, tasks: [] })
  const [open, setOpen] = useState(false)
  const [host, setHost] = useState('')
  const [direction, setDirection] = useState('')
  const [state, setState] = useState('')
  useEffect(() => {
    const api = window.novaTransfers
    if (!api) return
    const receive = (event: TaskSnapshot) => setSnapshot(previous => previous.version < event.version ? event : previous)
    const unsubscribe = api.onChange(receive)
    void api.list().then(receive)
    return unsubscribe
  }, [])
  const { tasks } = snapshot
  if (!tasks.length && !snapshot.warning) return null
  const active = tasks.filter(inProgress)
  const speed = active.reduce((sum, item) => sum + item.speed, 0)
  const batches = new Map<string, { completed: number; failed: number; skipped: number }>()
  for (const task of tasks) {
    if (!task.batchId) continue
    const batch = batches.get(task.batchId) ?? { completed: 0, failed: 0, skipped: 0 }
    if (task.state === 'completed' || task.state === 'failed' || task.state === 'skipped') batch[task.state]++
    batches.set(task.batchId, batch)
  }
  const visible = tasks.filter(item => (!host || item.host === host) && (!direction || item.direction === direction) && (!state || item.state === state))
  return <section aria-label="传输中心" className="max-h-56 shrink-0 overflow-auto border-t bg-background text-xs">
    <div className="sticky top-0 flex flex-wrap items-center gap-2 bg-background px-3 py-1">
      <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>传输中心 · {active.length} 项进行中</Button>
      {snapshot.warning && <span role="alert">{snapshot.warning}</span>}
      {active.length > 0 && <span>{formatFileSize(speed)}/s</span>}
      {open && <>
        <NativeSelect aria-label="筛选主机" value={host} onChange={e => setHost(e.target.value)}>
          <NativeSelectOption value="">全部主机</NativeSelectOption>
          {[...new Set(tasks.map(item => item.host))].map(value => <NativeSelectOption key={value} value={value}>{value}</NativeSelectOption>)}
        </NativeSelect>
        <NativeSelect aria-label="筛选方向" value={direction} onChange={e => setDirection(e.target.value)}>
          <NativeSelectOption value="">全部方向</NativeSelectOption>
          <NativeSelectOption value="upload">上传</NativeSelectOption>
          <NativeSelectOption value="download">下载</NativeSelectOption>
        </NativeSelect>
        <NativeSelect aria-label="筛选状态" value={state} onChange={e => setState(e.target.value)}>
          <NativeSelectOption value="">全部状态</NativeSelectOption>
          {Object.entries(labels).map(([key, label]) => <NativeSelectOption key={key} value={key}>{label}</NativeSelectOption>)}
        </NativeSelect>
        <Button variant="outline" size="xs" onClick={() => { setHost(''); void window.novaTransfers?.clear() }}>清除已结束</Button>
      </>}
    </div>
    {open && [...batches].map(([id, counts]) => <p key={id} className="px-4 py-1 text-muted-foreground">
      批次 {id.slice(0, 8)} · 完成 {counts.completed} · 失败 {counts.failed} · 跳过 {counts.skipped}
    </p>)}
    {open && visible.toReversed().map(task => <TransferRow key={task.id} task={task} />)}
  </section>
}

function TransferRow({ task }: { task: Transfer }) {
  const [error, setError] = useState('')
  const act = (action: 'pause' | 'resume' | 'retry' | 'keep' | 'skip') => {
    setError('')
    void window.novaTransfers?.[action](task.id).catch(() => setError('请连接原主机并确认文件路径。'))
  }
  const eta = task.total !== null && task.speed > 0 ? Math.ceil((task.total - task.transferred) / task.speed) : null
  return <div className="flex items-center gap-3 border-t px-4 py-2 tabular-nums">
    <span className="min-w-0 flex-1 truncate" title={task.host}>{task.host}</span>
    <span className="min-w-0 flex-1 truncate" title={task.name}>{task.batchId && task.batchId.slice(0, 8) + ' · '}{task.direction === 'upload' ? '上传' : '下载'} · {task.name}</span>
    <span>{formatFileSize(task.transferred)} / {task.total === null ? '—' : formatFileSize(task.total)}</span>
    <span className="max-w-48 truncate" title={task.error}>{task.error || labels[task.state]}</span>
    {task.state === 'completed' && <Button size="xs" variant="outline" onClick={() => void window.novaTransfers?.reveal(task.id)}>打开位置</Button>}
    {error && <span>{error}</span>}
    {task.state === 'conflict' && <>
      <Button size="xs" variant="outline" onClick={() => act('skip')}>跳过</Button>
      <Button size="xs" variant="outline" onClick={() => act('keep')}>保留两份</Button>
    </>}
    {task.state === 'paused' && <Button size="xs" variant="outline" onClick={() => void window.novaTransfers?.cancel(task.id)}>取消</Button>}
    {task.state === 'running' && <Button size="xs" variant="outline" onClick={() => act('pause')}>暂停</Button>}
    {(task.state === 'paused' || task.state === 'interrupted') && <Button size="xs" variant="outline" onClick={() => act('resume')}>继续</Button>}
    {task.state === 'failed' && <Button size="xs" variant="outline" onClick={() => act('retry')}>重试</Button>}
    {inProgress(task) && task.state !== 'publishing' && <>
      <span>{formatFileSize(task.speed)}/s · {eta === null ? '—' : eta + ' 秒'}</span>
      <Button size="xs" variant="outline" onClick={() => void window.novaTransfers?.cancel(task.id)}>取消</Button>
    </>}
  </div>
}
