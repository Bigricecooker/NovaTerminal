import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIcon, ArrowDownIcon, ArrowUpIcon, CpuIcon, HardDriveIcon, MemoryStickIcon, NetworkIcon, PauseIcon, PlayIcon, RefreshCwIcon, ServerIcon, XIcon } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { formatFileSize } from '@shared/sftp'
import { formatDuration, formatRate, type RemoteMetrics } from '@shared/remote-ops'

const HISTORY_LIMIT = 201
const INTERVAL_OPTIONS = [
  { label: '3 秒', value: 3_000 },
  { label: '5 秒', value: 5_000 },
  { label: '10 秒', value: 10_000 },
  { label: '手动', value: 0 },
] as const

function CpuSparkline({ values }: { values: (number | null)[] }) {
  if (values.length < 2) return null
  const width = 240
  const height = 44
  const step = width / (HISTORY_LIMIT - 1)
  const start = HISTORY_LIMIT - values.length
  const points = values.map((value, index) => {
    if (value === null) return null
    const x = Math.round((start + index) * step * 10) / 10
    const y = Math.round((height - (Math.min(100, Math.max(0, value)) / 100) * (height - 6) - 3) * 10) / 10
    return `${index && values[index - 1] !== null ? 'L' : 'M'}${x},${y}`
  })
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-11 w-full overflow-visible" aria-hidden="true">
      <line x1="0" y1={height - 1} x2={width} y2={height - 1} className="stroke-border" strokeWidth="1" />
      <path fill="none" className="stroke-primary" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" d={points.join(' ')} />
    </svg>
  )
}

export function RemoteMonitor({ sessionId, label, active, connected, onClose }: {
  sessionId: string; label: string; active: boolean; connected: boolean; onClose: () => void
}) {
  const [metrics, setMetrics] = useState<RemoteMetrics | null>(null)
  const [cpuHistory, setCpuHistory] = useState<(number | null)[]>([])
  const [intervalMs, setIntervalMs] = useState<number>(3_000)
  const [paused, setPaused] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [unsupported, setUnsupported] = useState(false)

  const mounted = useRef(false)
  const inFlight = useRef(false)
  const hasMetrics = useRef(false)
  const timer = useRef<number | null>(null)

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const accept = useCallback((next: RemoteMetrics) => {
    hasMetrics.current = true
    setMetrics(next)
    setError('')
    setUnsupported(false)
    const limit = Math.min(HISTORY_LIMIT, 1 + Math.floor(600000 / (intervalMs || 3000)))
    setCpuHistory(history => [...history.slice(1 - limit), next.cpuPercent])
  }, [intervalMs])

  const fetchMetrics = useCallback(async (): Promise<RemoteMetrics | null> => {
    const api = window.novaRemote
    if (!api || inFlight.current) return null
    inFlight.current = true
    setLoading(true)
    try {
      const next = await api.metrics(sessionId)
      if (!mounted.current) return null
      accept(next)
      return next
    } catch (failure) {
      if (!mounted.current) return null
      const message = failure instanceof Error ? failure.message : '无法获取远端系统监控数据。'
      setError(message)
      if (message.includes('未开启 SSH exec')) setUnsupported(true)
      return null
    } finally {
      inFlight.current = false
      if (mounted.current) setLoading(false)
    }
  }, [sessionId, accept])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; clearTimer() }
  }, [clearTimer])

  useEffect(() => {
    clearTimer()
    if (!active || !connected || unsupported) return
    let cancelled = false
    const schedule = (delayMs: number) => {
      if (cancelled || paused || intervalMs <= 0) return
      timer.current = window.setTimeout(() => { void run(false) }, delayMs)
    }
    const run = async (initial: boolean) => {
      if (!initial && (paused || intervalMs <= 0)) return
      const result = await fetchMetrics()
      if (cancelled || !mounted.current) return
      if (initial && result && result.linux && result.cpuPercent === null) {
        // Take a quick second sample so CPU and network rates appear without blocking remote shell.
        if (!paused) timer.current = window.setTimeout(() => { void run(false) }, 1_000)
        return
      }
      schedule(intervalMs)
    }
    const api = window.novaRemote
    if (!api || paused) return
    if (!intervalMs) {
      if (!hasMetrics.current) void run(true)
      return () => { cancelled = true; clearTimer() }
    }
    const subscription = crypto.randomUUID()
    const unsubscribe = api.onMetrics(event => {
      if (cancelled || event.id !== sessionId || event.subscription !== subscription) return
      if (event.metrics) accept(event.metrics)
      else if (event.error === 'snapshot') void run(true)
      else if (event.error) { setError(event.error); setUnsupported(true) }
    })
    void api.startMonitor(sessionId, subscription, intervalMs).catch(() => {
      if (!cancelled) setError('无法启动监控。')
    })
    return () => {
      cancelled = true
      clearTimer()
      unsubscribe()
      void api.stopMonitor(sessionId, subscription).catch(() => {})
    }
  }, [active, connected, paused, intervalMs, unsupported, fetchMetrics, clearTimer, sessionId, accept])

  const memPercent = metrics?.memory && metrics.memory.totalBytes > 0
    ? Math.round((metrics.memory.usedBytes / metrics.memory.totalBytes) * 1000) / 10
    : 0
  const swapPercent = metrics?.memory && metrics.memory.swapTotalBytes > 0
    ? Math.round((metrics.memory.swapUsedBytes / metrics.memory.swapTotalBytes) * 1000) / 10
    : 0

  return (
    <aside aria-label={`系统监控 · ${label}`} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t bg-background text-sm lg:w-96 lg:max-w-1/2 lg:flex-none lg:border-t-0 lg:border-l">
      <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-2">
        <ActivityIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <h2 className="min-w-0 flex-1 truncate font-medium" title={`系统监控 · ${label}`}>系统监控</h2>
        <NativeSelect
          size="sm"
          aria-label="监控刷新间隔"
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
          aria-label="立即刷新监控"
          title="立即刷新"
          disabled={!connected || loading}
          onClick={() => { setUnsupported(false); void fetchMetrics() }}
        >
          <RefreshCwIcon className={loading ? 'animate-spin' : undefined} />
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="关闭系统监控" title="关闭系统监控" onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3" aria-busy={loading}>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {metrics && !metrics.linux && (
          <Alert>
            <AlertDescription>当前远端为 {metrics.os ?? '非 Linux'} 系统，仅展示可用基础信息。</AlertDescription>
          </Alert>
        )}

        {!metrics ? (
          <Empty className="min-h-0 flex-1 border-0 p-4">
            <EmptyHeader>
              <EmptyTitle>{loading ? '正在采集远端监控数据…' : '暂无监控数据'}</EmptyTitle>
              <EmptyDescription>{connected ? '通过独立只读 SSH 通道采集，不影响交互终端。' : 'SSH 会话已断开，重连后可继续查看。'}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <section className="flex flex-col gap-2 rounded-md border p-3" aria-label="主机概览">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 font-medium">
                  <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{metrics.hostname ?? '未知主机'}</span>
                </div>
                <Badge variant="secondary" className="shrink-0">{metrics.os ?? '未知系统'}</Badge>
              </div>
              {metrics.kernel && <p className="truncate text-xs text-muted-foreground" title={metrics.kernel}>{metrics.kernel}</p>}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>运行时间：{formatDuration(metrics.uptimeSeconds)}</span>
                <span className="font-mono tabular-nums">
                  负载：{metrics.loadAverage ? metrics.loadAverage.map((v) => v.toFixed(2)).join(' / ') : '—'}
                </span>
              </div>
            </section>

            <section className="flex flex-col gap-2 rounded-md border p-3" aria-label="CPU 使用率">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium">
                  <CpuIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>CPU</span>
                </div>
                <span className="font-mono text-sm font-medium tabular-nums">
                  {metrics.cpuPercent !== null ? `${metrics.cpuPercent.toFixed(1)}%` : metrics.linux ? '采样中…' : '不支持'}
                </span>
              </div>
              <Progress value={metrics.cpuPercent ?? 0} aria-label="CPU 占用" />
              <CpuSparkline values={cpuHistory} />
            </section>

            <section className="flex flex-col gap-2 rounded-md border p-3" aria-label="内存与交换分区">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium">
                  <MemoryStickIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>内存</span>
                </div>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {metrics.memory ? `${formatFileSize(metrics.memory.usedBytes)} / ${formatFileSize(metrics.memory.totalBytes)} (${memPercent}%)` : '不支持'}
                </span>
              </div>
              <Progress value={memPercent} aria-label="内存占用" />
              {metrics.memory && metrics.memory.swapTotalBytes > 0 && (
                <>
                  <Separator />
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>Swap</span>
                    <span className="font-mono tabular-nums">
                      {formatFileSize(metrics.memory.swapUsedBytes)} / {formatFileSize(metrics.memory.swapTotalBytes)} ({swapPercent}%)
                    </span>
                  </div>
                  <Progress value={swapPercent} aria-label="Swap 占用" />
                </>
              )}
            </section>

            <section className="flex flex-col gap-2 rounded-md border p-3" aria-label="网络吞吐">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium">
                  <NetworkIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>网络</span>
                </div>
                <span className="text-xs text-muted-foreground">
                  {metrics.network ? `${metrics.network.interfaces} 个活动接口` : '不支持'}
                </span>
              </div>
              {metrics.network && (
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="flex flex-col gap-0.5 rounded bg-muted/50 px-2.5 py-1.5">
                    <span className="flex items-center gap-1 text-muted-foreground">
                      <ArrowDownIcon className="size-3" aria-hidden="true" />
                      下行
                    </span>
                    <span className="font-mono font-medium tabular-nums">{formatRate(metrics.network.rxRate)}</span>
                    <span className="font-mono text-muted-foreground tabular-nums">总计 {formatFileSize(metrics.network.rxBytes)}</span>
                  </div>
                  <div className="flex flex-col gap-0.5 rounded bg-muted/50 px-2.5 py-1.5">
                    <span className="flex items-center gap-1 text-muted-foreground">
                      <ArrowUpIcon className="size-3" aria-hidden="true" />
                      上行
                    </span>
                    <span className="font-mono font-medium tabular-nums">{formatRate(metrics.network.txRate)}</span>
                    <span className="font-mono text-muted-foreground tabular-nums">总计 {formatFileSize(metrics.network.txBytes)}</span>
                  </div>
                </div>
              )}
            </section>

            <section className="flex flex-col gap-2 rounded-md border p-3" aria-label="磁盘占用">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium">
                  <HardDriveIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>磁盘</span>
                </div>
                <span className="text-xs text-muted-foreground">{metrics.disks.length} 个挂载点</span>
              </div>
              {metrics.disks.length === 0 ? (
                <p className="text-xs text-muted-foreground">未检测到常规挂载磁盘。</p>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {metrics.disks.map((disk) => (
                    <div key={disk.mount} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="min-w-0 truncate font-mono" title={disk.mount}>{disk.mount}</span>
                        <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                          {formatFileSize(disk.usedBytes)} / {formatFileSize(disk.totalBytes)} ({disk.percent}%)
                        </span>
                      </div>
                      <Progress value={disk.percent} aria-label={`${disk.mount} 磁盘占用`} />
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-1.5 text-xs text-muted-foreground">
        <span>{paused || intervalMs === 0 ? '已暂停自动刷新' : `每 ${intervalMs / 1_000} 秒自动刷新`}</span>
        <span className="font-mono tabular-nums">
          {metrics ? `更新于 ${new Date(metrics.sampledAt).toLocaleTimeString()}` : '未采样'}
        </span>
      </div>
    </aside>
  )
}
