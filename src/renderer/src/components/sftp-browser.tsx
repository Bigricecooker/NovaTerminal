import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ArrowUpIcon, CornerDownLeftIcon, DownloadIcon, FileIcon, FolderIcon, Link2Icon, RefreshCwIcon, SearchIcon, Unlink2Icon, UploadIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Progress } from '@/components/ui/progress'
import { formatFileSize, type SftpProgress, type SftpResult } from '@shared/sftp'

import { inProgress, type TaskSnapshot } from '@shared/transfers'

async function observeTask(taskId: string, signal: AbortSignal): Promise<SftpResult> {
  const api = window.novaTransfers
  if (!api) throw new Error('传输中心不可用。')
  signal.throwIfAborted()
  return new Promise<SftpResult>((resolve, reject) => {
    function receive(snapshot: TaskSnapshot) {
      const task = snapshot.tasks.find(item => item.id === taskId)
      if (!task || inProgress(task)) return
      if (task.state === 'paused') return
      if (task.state === 'completed') resolve({ kind: 'file', name: task.name })
      else reject(new Error(task.error ?? '传输已停止。'))
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    const unsubscribe = api.onChange(receive)
    signal.addEventListener('abort', unsubscribe, { once: true })
    void api.list().then(receive, reject)
  })
}

export function SftpBrowser({ sessionId, label, active, connected, terminalDirectory, onFollowChange, onSyncDirectory, onClose }: {
  sessionId: string; label: string; active: boolean; connected: boolean; terminalDirectory: string | null
  onFollowChange?: (enabled: boolean) => void; onSyncDirectory?: () => void; onClose: () => void
}) {
  const [directory, setDirectory] = useState<(Extract<SftpResult, { kind: 'directory' }> & { requestedPath: string }) | null>(null)
  const [path, setPath] = useState('.')
  const [filter, setFilter] = useState('')
  const [follow, setFollow] = useState(true)
  const [attemptedPath, setAttemptedPath] = useState<string | null>(null)
  const [tracking, setTracking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<SftpProgress | null>(null)
  const mounted = useRef(false)
  const currentTask = useRef<string | null>(null)
  const observer = useRef<AbortController | null>(null)
  const running = useRef(false)
  const followVersion = useRef(0)
  const directoryPath = useRef<string | null>(null)
  const pathId = useId()
  const followPath = follow ? terminalDirectory ?? '.' : null
  const pathDirty = directory === null || path !== directory.path
  const canTransfer = connected && !busy && directory !== null && path === directory.path
    && (!followPath || directory.requestedPath === followPath)
  const query = filter.trim().toLowerCase()
  const visibleEntries = directory ? (query ? directory.entries.filter((entry) => entry.name.toLowerCase().includes(query)) : directory.entries) : []

  const perform = useCallback(async (operation: 'list' | 'upload' | 'download', target: string, version?: number) => {
    const api = window.novaSftp
    const discarded = () => version !== undefined && version !== followVersion.current
    if (!api || running.current || discarded()) return
    observer.current?.abort()
    observer.current = null
    currentTask.current = null
    setTracking(false)
    running.current = true
    const controller = new AbortController()
    if (operation !== 'list') observer.current = controller
    if (operation === 'list') setAttemptedPath(target)
    setBusy(true); setError(''); setMessage(operation === 'list' ? '正在读取目录…' : '正在选择文件…'); setProgress(null)
    try {
      const submitted = await api[operation](sessionId, target)
      if (submitted && 'taskIds' in submitted) {
        if (mounted.current) setMessage(`已提交 ${submitted.taskIds.length} 个文件，请在传输中心查看。`)
        return
      }
      if (submitted && 'taskId' in submitted && !controller.signal.aborted) {
        currentTask.current = submitted.taskId
        running.current = false
        setTracking(true)
        setBusy(false)
        setMessage('已提交传输，可在传输中心查看。')
      }
      const result = submitted && 'taskId' in submitted ? await observeTask(submitted.taskId, controller.signal) : submitted
      if (!mounted.current || controller.signal.aborted || discarded()) return
      if (result?.kind === 'paused') return
      if (result?.kind === 'directory') {
        if (directoryPath.current !== result.path) setFilter('')
        directoryPath.current = result.path
        setDirectory({ ...result, requestedPath: target })
        setPath(result.path)
        setMessage('')
      } else {
        setMessage(result ? `${operation === 'upload' ? '上传' : '下载'}完成：${result.name}` : '已取消文件选择。')
        if (result && operation === 'upload') {
          running.current = true
          setBusy(true)
          try {
            const listing = await api.list(sessionId, target)
            if (mounted.current && listing.kind === 'directory') {
              setDirectory((current) => current && { ...listing, requestedPath: current.requestedPath })
              setPath(listing.path)
            }
          } catch {
            if (mounted.current) setError('文件已上传，但目录未刷新。可点击“刷新”重试。')
          }
        }
      }
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted && !discarded()) { setMessage(''); setError(failure instanceof Error ? failure.message : '文件操作失败，请重试。') }
    } finally {
      if (!controller.signal.aborted) {
        currentTask.current = null
        controller.abort()
        observer.current = null
        running.current = false
        if (mounted.current) {
          if (discarded()) setMessage('')
          setTracking(false)
          setBusy(false)
        }
      }
    }
  }, [sessionId])

  useEffect(() => {
    mounted.current = true
    const unsubscribe = window.novaSftp?.onProgress((event) => {
      if (event.id === sessionId && currentTask.current && currentTask.current === event.taskId) { setProgress(event); setMessage('正在传输…') }
    })
    return () => { mounted.current = false; unsubscribe?.(); if (observer.current) observer.current.abort(); else if (running.current) void window.novaSftp?.cancel(sessionId).catch(() => {}) }
  }, [sessionId])
  useEffect(() => {
    onFollowChange?.(follow)
    if (active && connected && follow) onSyncDirectory?.()
  }, [active, connected, follow, onFollowChange, onSyncDirectory])
  useEffect(() => {
    if (!active || !connected || busy || !followPath || attemptedPath === followPath) return
    const version = followVersion.current
    const timer = window.setTimeout(() => { void perform('list', followPath, version) }, 200)
    return () => window.clearTimeout(timer)
  }, [active, connected, busy, followPath, attemptedPath, perform])

  const setFollowing = (enabled: boolean) => {
    setFollow(enabled)
    if (enabled) setAttemptedPath(null)
    else followVersion.current += 1
  }
  const folder = async (direction: 'upload' | 'download', path: string) => {
    observer.current?.abort()
    observer.current = null
    currentTask.current = null
    setTracking(false)
    setProgress(null)
    setBusy(true)
    setMessage('正在处理目录…')
    setError('')
    try {
      const result = await window.novaSftp?.folder(sessionId, direction, path)
      setMessage(result ? `已提交 ${result.count} 个文件，跳过 ${result.skipped} 项。` : '已取消目录选择。')
    } catch (failure) { setError(failure instanceof Error ? failure.message : '目录传输失败。'); setMessage('') }
    finally { setBusy(false) }
  }
  const browse = (target: string) => { setFollowing(false); void perform('list', target) }
  const refresh = () => { if (follow) onSyncDirectory?.(); void perform('list', followPath ?? directory?.path ?? '.') }
  const cancel = () => { void (currentTask.current ? window.novaTransfers?.cancel(currentTask.current) : window.novaSftp?.cancel(sessionId))?.catch((failure: unknown) => { if (mounted.current) setError(failure instanceof Error ? failure.message : '无法取消文件操作。') }) }
  const showPausedBanner = connected && !follow && terminalDirectory !== null && directory?.path !== terminalDirectory

  return (
    <aside aria-label={`文件传输 · ${label}`} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t bg-background text-sm lg:w-96 lg:max-w-1/2 lg:flex-none lg:border-t-0 lg:border-l">
      <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-2">
        <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <h2 className="min-w-0 flex-1 truncate font-medium" title={`文件传输 · ${label}`}>文件传输</h2>
        {directory?.connection && <span className="truncate text-xs text-muted-foreground" title={directory.connection}>{directory.connection}</span>}
        <Button
          size="xs"
          variant={follow ? 'secondary' : 'ghost'}
          role="switch"
          aria-checked={follow}
          aria-label="跟随终端目录"
          title={follow ? '已开启跟随终端目录（点击暂停）' : '已暂停跟随终端目录（点击恢复）'}
          disabled={!connected}
          onClick={() => setFollowing(!follow)}
        >
          {follow ? <Link2Icon data-icon="inline-start" /> : <Unlink2Icon data-icon="inline-start" />}
          跟随
        </Button>
        <Button
          size="xs"
          aria-label="上传文件"
          title="上传文件到当前目录"
          disabled={!canTransfer}
          onClick={() => { if (canTransfer) void perform('upload', directory.path) }}
        >
          <UploadIcon data-icon="inline-start" />
          上传
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="上传目录" title="上传目录" disabled={!canTransfer}
          onClick={() => { if (directory) void folder('upload', directory.path) }}><FolderIcon /></Button>
        <Button size="icon-xs" variant="ghost" aria-label="关闭文件传输" title="关闭文件传输" onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <form className="flex shrink-0 items-center gap-1.5 px-3 py-2" onSubmit={(event) => { event.preventDefault(); if (connected && !busy && path) browse(path) }}>
        <Button
          type="button"
          size="icon-sm"
          variant="outline"
          aria-label="上级目录"
          title="上级目录"
          disabled={!connected || busy || !directory || directory.path === '/'}
          onClick={() => { if (directory) browse(`${directory.path}/..`) }}
        >
          <ArrowUpIcon />
        </Button>
        <InputGroup className="flex-1">
          <InputGroupInput
            id={pathId}
            aria-label="远端目录"
            value={path}
            maxLength={4096}
            disabled={!connected || busy}
            className="font-mono text-xs"
            onChange={(event) => { setFollowing(false); setPath(event.target.value) }}
          />
          <InputGroupAddon align="inline-end" className="gap-0.5">
            {pathDirty && (
              <InputGroupButton type="submit" size="icon-xs" aria-label="打开目录" title="打开目录" disabled={!connected || busy || !path}>
                <CornerDownLeftIcon />
              </InputGroupButton>
            )}
            <InputGroupButton type="button" size="icon-xs" aria-label="刷新目录" title="刷新目录" disabled={!connected || busy} onClick={refresh}>
              <RefreshCwIcon />
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </form>

      {showPausedBanner && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 truncate" title={terminalDirectory}>
            已暂停跟随 · 终端在 <code className="font-mono text-foreground">{terminalDirectory}</code>
          </span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => setFollowing(true)}>同步</Button>
        </div>
      )}

      {connected && follow && !terminalDirectory && (
        <p className="shrink-0 px-3 pb-1.5 text-xs text-muted-foreground">等待远端 Shell 报告目录，可手动浏览。</p>
      )}

      {(error || !connected) && (
        <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          {!connected && <Alert><AlertDescription>SSH 会话已断开，请重新连接。</AlertDescription></Alert>}
        </div>
      )}

      {directory && directory.entries.length > 0 && (
        <div className="flex shrink-0 items-center border-t bg-muted/20 px-3 py-1.5">
          <InputGroup className="h-7 bg-background">
            <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
            <InputGroupInput
              aria-label="筛选当前目录"
              placeholder="筛选当前目录"
              value={filter}
              maxLength={255}
              className="text-xs"
              onChange={(event) => setFilter(event.target.value)}
            />
            <InputGroupAddon align="inline-end" className="gap-1">
              <span className="text-xs tabular-nums text-muted-foreground">
                {query ? `${visibleEntries.length}/${directory.entries.length}` : `${directory.entries.length} 项`}
              </span>
              {filter && (
                <InputGroupButton size="icon-xs" aria-label="清除筛选" title="清除筛选" onClick={() => setFilter('')}>
                  <XIcon />
                </InputGroupButton>
              )}
            </InputGroupAddon>
          </InputGroup>
        </div>
      )}

      <div className="min-h-16 flex-1 overflow-y-auto border-t" aria-label="远端文件" aria-busy={busy}>
        {visibleEntries.length > 0 && directory ? (
          <ul className="divide-y">
            {visibleEntries.map((entry) => (
              <li key={entry.name} className="min-w-0">
                {entry.kind === 'directory' ? (
                  <div className="flex items-center pr-3"><button
                    type="button"
                    className="flex min-h-9 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                    aria-label={`打开目录 ${entry.name}`}
                    title={entry.name}
                    disabled={!connected || busy}
                    onClick={() => { browse(`${directory.path === '/' ? '' : directory.path}/${entry.name}`) }}
                  >
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">目录</span>
                  </button>
                    <Button variant="ghost" size="icon-xs" aria-label={`下载目录 ${entry.name}`} title="下载目录" disabled={!canTransfer}
                      onClick={() => void folder('download', `${directory.path === '/' ? '' : directory.path}/${entry.name}`)}><DownloadIcon /></Button>
                  </div>
                ) : (
                  <div className="flex min-h-9 min-w-0 items-center gap-2 px-3 py-1.5 transition-colors hover:bg-muted/40">
                    <FileIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate" title={entry.name}>{entry.name}</span>
                    <span
                      className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground"
                      title={entry.kind === 'file' ? `${entry.size.toLocaleString()} B` : undefined}
                    >
                      {entry.kind === 'file' ? formatFileSize(entry.size) : '其他'}
                    </span>
                    {entry.kind === 'file' && (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`下载 ${entry.name}`}
                        title={`下载 ${entry.name}`}
                        disabled={!canTransfer}
                        onClick={() => { void perform('download', `${directory.path === '/' ? '' : directory.path}/${entry.name}`) }}
                      >
                        <DownloadIcon />
                      </Button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <Empty className="py-8">
            <EmptyHeader>
              <EmptyTitle>{!directory ? '尚未读取目录' : query ? '无匹配项' : '目录为空'}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
      </div>

      {(busy || message) && (
        <div className="flex shrink-0 flex-col gap-1.5 border-t bg-muted/30 px-3 py-2" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={message}>{message}</span>
            {tracking && progress && (
              <span className="shrink-0 font-mono tabular-nums text-muted-foreground" title={`${progress.transferred.toLocaleString()} / ${progress.total.toLocaleString()} B`}>
                {formatFileSize(progress.transferred)} / {formatFileSize(progress.total)}
              </span>
            )}
            {busy || tracking ? (
              <Button size="xs" variant="outline" onClick={cancel}>取消操作</Button>
            ) : (
              <Button size="icon-xs" variant="ghost" aria-label="关闭状态提示" title="关闭状态提示" onClick={() => { setMessage(''); setProgress(null) }}>
                <XIcon />
              </Button>
            )}
          </div>
          {tracking && progress && (
            <Progress aria-label="文件传输进度" value={progress.total ? progress.transferred / progress.total * 100 : 0} />
          )}
        </div>
      )}
    </aside>
  )
}
