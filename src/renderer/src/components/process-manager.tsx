import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ListTreeIcon, PauseIcon, PlayIcon, RefreshCwIcon, SearchIcon, SkullIcon, SquareIcon, XIcon } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { formatFileSize } from '@shared/sftp'
import { composing } from '@shared/terminal-interactions'
import type { ProcessSignal, RemoteProcess, RemoteProcessList } from '@shared/remote-ops'

type SortField = 'cpu' | 'memory' | 'pid'

const INTERVAL_OPTIONS = [
  { label: '3 秒', value: 3_000 },
  { label: '5 秒', value: 5_000 },
  { label: '10 秒', value: 10_000 },
  { label: '手动', value: 0 },
] as const

export function ProcessManager({ sessionId, label, active, connected, onClose }: {
  sessionId: string; label: string; active: boolean; connected: boolean; onClose: () => void
}) {
  const [list, setList] = useState<RemoteProcessList | null>(null)
  const [query, setQuery] = useState('')
  const [sortBy, setSortBy] = useState<SortField>('cpu')
  const [intervalMs, setIntervalMs] = useState<number>(5_000)
  const [paused, setPaused] = useState(false)
  const [loading, setLoading] = useState(false)
  const [acting, setActing] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [unsupported, setUnsupported] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<{ process: RemoteProcess; signal: ProcessSignal } | null>(null)

  const mounted = useRef(false)
  const inFlight = useRef<Promise<void> | null>(null)
  const hasLoaded = useRef(false)
  const timer = useRef<number | null>(null)

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const fetchProcesses = useCallback(async () => {
    const api = window.novaRemote
    if (!api || inFlight.current) return
    setLoading(true)
    const task = (async () => {
      try {
        const next = await api.processes(sessionId)
        if (!mounted.current) return
        hasLoaded.current = true
        setList(next)
        setError('')
        setUnsupported(false)
      } catch (failure) {
        if (!mounted.current) return
        const message = failure instanceof Error ? failure.message : '无法获取远端进程列表。'
        setError(message)
        if (message.includes('未开启 SSH exec')) setUnsupported(true)
      } finally {
        inFlight.current = null
        if (mounted.current) setLoading(false)
      }
    })()
    inFlight.current = task
    await task
  }, [sessionId])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; clearTimer() }
  }, [clearTimer])

  useEffect(() => {
    if (!notice) return
    const handle = window.setTimeout(() => setNotice(''), 4_000)
    return () => window.clearTimeout(handle)
  }, [notice])

  // Pause automatic polling while a confirmation dialog or signal action is active to prevent row shifts.
  const pollingSuspended = paused || intervalMs <= 0 || confirmTarget !== null || acting

  useEffect(() => {
    clearTimer()
    if (!active || !connected || unsupported) return
    let cancelled = false
    const schedule = () => {
      if (cancelled || pollingSuspended) return
      timer.current = window.setTimeout(() => { void run(false) }, intervalMs)
    }
    const run = async (initial: boolean) => {
      if (!initial && pollingSuspended) return
      await fetchProcesses()
      if (!cancelled && mounted.current) schedule()
    }
    if (!hasLoaded.current) void run(true)
    else schedule()
    return () => { cancelled = true; clearTimer() }
  }, [active, connected, unsupported, pollingSuspended, intervalMs, fetchProcesses, clearTimer])

  const sendSignal = async (target: { process: RemoteProcess; signal: ProcessSignal }) => {
    const api = window.novaRemote
    if (!api || acting) return
    setConfirmTarget(null)
    setActing(true)
    setError('')
    setNotice('')
    try {
      // Wait for any in-flight poll so the single-request session limit is respected.
      if (inFlight.current) await inFlight.current
      if (!mounted.current) return
      if (!target.process.reference) throw new Error('无法确认进程身份，请刷新。')
      await api.signalProcess(sessionId, target.process.pid, target.signal, target.process.reference)
      if (!mounted.current) return
      await fetchProcesses()
      setNotice(`已向进程 ${target.process.pid} 发送 SIG${target.signal}。请查看刷新后的进程状态。`)
    } catch (failure) {
      if (!mounted.current) return
      await fetchProcesses()
      setError(failure instanceof Error ? failure.message : '发送进程终止信号失败。')
    } finally {
      if (mounted.current) setActing(false)
    }
  }

  const visibleProcesses = useMemo(() => {
    if (!list) return []
    const needle = query.trim().toLowerCase()
    const filtered = needle
      ? list.processes.filter((item) =>
        String(item.pid).includes(needle)
        || item.user.toLowerCase().includes(needle)
        || item.command.toLowerCase().includes(needle))
      : [...list.processes]
    filtered.sort((a, b) => {
      if (sortBy === 'pid') return a.pid - b.pid
      if (sortBy === 'memory') return (b.rssBytes ?? -1) - (a.rssBytes ?? -1) || (b.memoryPercent ?? -1) - (a.memoryPercent ?? -1) || a.pid - b.pid
      return (b.cpuPercent ?? -1) - (a.cpuPercent ?? -1) || (b.rssBytes ?? -1) - (a.rssBytes ?? -1) || a.pid - b.pid
    })
    return filtered
  }, [list, query, sortBy])

  return (
    <aside aria-label={`进程管理 · ${label}`} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t bg-background text-sm lg:w-96 lg:max-w-1/2 lg:flex-none lg:border-t-0 lg:border-l">
      <AlertDialog open={confirmTarget !== null} onOpenChange={(open) => { if (!open) setConfirmTarget(null) }}>
        <AlertDialogContent onEscapeKeyDown={(event) => { if (composing(event)) event.preventDefault() }}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmTarget?.signal === 'KILL' ? '强制结束进程（SIGKILL）？' : '结束进程（SIGTERM）？'}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2 text-sm text-muted-foreground">
                <p>
                  {confirmTarget?.signal === 'KILL'
                    ? 'SIGKILL 会立即强制终止目标进程，未保存的数据可能丢失。'
                    : '将向目标进程发送 SIGTERM 请求正常退出。仅使用当前 SSH 用户权限执行，不会自动提权。'}
                </p>
                {confirmTarget && (
                  <div className="flex flex-col gap-1 rounded-md border bg-muted/50 p-2.5 font-mono text-xs text-foreground">
                    <span>{label} · PID {confirmTarget.process.pid} · 用户 {confirmTarget.process.user}</span>
                    <span className="break-all text-muted-foreground">{confirmTarget.process.command}</span>
                  </div>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant={confirmTarget?.signal === 'KILL' ? 'destructive' : 'default'}
              onClick={(event) => {
                event.preventDefault()
                if (confirmTarget) void sendSignal(confirmTarget)
              }}
            >
              {confirmTarget?.signal === 'KILL' ? '确认强杀' : '确认结束'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-2">
        <ListTreeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <h2 className="min-w-0 flex-1 truncate font-medium" title={`进程管理 · ${label}`}>进程管理</h2>
        <NativeSelect
          size="sm"
          aria-label="进程刷新间隔"
          className="w-20"
          value={String(intervalMs)}
          disabled={!connected}
          onChange={(event) => {
            const value = Number(event.target.value)
            setIntervalMs(value)
            if (value > 0) setPaused(false)
          }}
        >
          {INTERVAL_OPTIONS.map((option) => (
            <NativeSelectOption key={option.value} value={String(option.value)}>{option.label}</NativeSelectOption>
          ))}
        </NativeSelect>
        {intervalMs > 0 && (
          <Button
            size="icon-xs"
            variant={paused ? 'secondary' : 'ghost'}
            aria-label={paused ? '恢复定时刷新' : '暂停定时刷新'}
            title={paused ? '恢复定时刷新' : '暂停定时刷新'}
            disabled={!connected}
            onClick={() => setPaused((current) => !current)}
          >
            {paused ? <PlayIcon /> : <PauseIcon />}
          </Button>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="立即刷新进程"
          title="立即刷新"
          disabled={!connected || loading || acting}
          onClick={() => { setUnsupported(false); void fetchProcesses() }}
        >
          <RefreshCwIcon className={loading ? 'animate-spin' : undefined} />
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="关闭进程管理" title="关闭进程管理" onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <InputGroup className="min-w-0 flex-1">
          <InputGroupAddon align="inline-start">
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="筛选进程"
            placeholder="搜索 PID、用户或命令…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </InputGroup>
        <NativeSelect
          size="sm"
          aria-label="进程排序方式"
          className="w-24 shrink-0"
          value={sortBy}
          onChange={(event) => setSortBy(event.target.value as SortField)}
        >
          <NativeSelectOption value="cpu">按 CPU</NativeSelectOption>
          <NativeSelectOption value="memory">按内存</NativeSelectOption>
          <NativeSelectOption value="pid">按 PID</NativeSelectOption>
        </NativeSelect>
      </div>

      {(error || notice) && (
        <div className="flex shrink-0 flex-col gap-2 border-b px-3 py-2">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {notice && (
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground" role="status">
              <span className="min-w-0 truncate">{notice}</span>
              <Button size="xs" variant="ghost" onClick={() => setNotice('')}>关闭</Button>
            </div>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label="远端进程列表" aria-busy={loading}>
        {!list ? (
          <Empty className="min-h-0 flex-1 border-0 p-4">
            <EmptyHeader>
              <EmptyTitle>{loading ? '正在获取远端进程列表…' : '暂无进程数据'}</EmptyTitle>
              <EmptyDescription>{connected ? '通过独立只读 SSH 通道获取当前用户可见进程。' : 'SSH 会话已断开，重连后可继续查看。'}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : visibleProcesses.length === 0 ? (
          <Empty className="min-h-0 flex-1 border-0 p-4">
            <EmptyHeader>
              <EmptyTitle>未找到匹配的进程</EmptyTitle>
              <EmptyDescription>{query ? '尝试调整搜索关键词或清空筛选条件。' : '远端未返回可见进程。'}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="flex flex-col divide-y">
            {visibleProcesses.map((proc) => {
              const protectedPid = proc.pid === 1 || !proc.reference
              return (
                <li key={proc.pid} className="flex flex-col gap-1 px-3 py-2 hover:bg-muted/40">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-xs font-medium tabular-nums">{proc.pid}</span>
                      <Badge variant="outline" className="max-w-24 shrink-0 truncate font-normal">{proc.user}</Badge>
                      {proc.stat && <span className="shrink-0 font-mono text-xs text-muted-foreground">{proc.stat}</span>}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {proc.cpuPercent !== null ? `${proc.cpuPercent.toFixed(1)}%` : '—'}
                      </span>
                      <span className="text-xs text-muted-foreground">·</span>
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {proc.rssBytes !== null ? formatFileSize(proc.rssBytes) : '—'}
                      </span>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`结束进程 ${proc.pid}`}
                        title={protectedPid ? '系统进程或无法确认身份，仅可查看' : `结束进程 ${proc.pid} (SIGTERM)`}
                        disabled={!connected || acting || protectedPid}
                        onClick={() => setConfirmTarget({ process: proc, signal: 'TERM' })}
                      >
                        <SquareIcon />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`强制结束进程 ${proc.pid}`}
                        title={protectedPid ? '系统进程或无法确认身份，仅可查看' : `强制结束进程 ${proc.pid} (SIGKILL)`}
                        disabled={!connected || acting || protectedPid}
                        onClick={() => setConfirmTarget({ process: proc, signal: 'KILL' })}
                      >
                        <SkullIcon />
                      </Button>
                    </div>
                  </div>
                  <details><summary className="cursor-pointer truncate font-mono text-xs text-muted-foreground" title={proc.command}>{proc.command}</summary>
                    <p className="break-all py-1 text-xs">父进程 {proc.ppid} · 已运行 {proc.elapsed || '—'} · 内存 {proc.memoryPercent ?? '—'}%{protectedPid ? ' · 只读' : ''}</p>
                  </details>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          {list
            ? (list.truncated ? `显示 ${visibleProcesses.length} / 共 ${list.total}（已截取前 ${list.processes.length}）` : `共 ${visibleProcesses.length} 个进程`)
            : '等待采样'}
        </span>
        <span>
          {confirmTarget ? '确认操作期间已暂停刷新' : paused || intervalMs === 0 ? '已暂停自动刷新' : `每 ${intervalMs / 1_000} 秒刷新`}
        </span>
      </div>
    </aside>
  )
}
