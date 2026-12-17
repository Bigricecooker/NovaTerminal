import type { Client, ClientChannel } from 'ssh2'
import { METRICS_SECTION_PREFIX, parseMetricsOutput, type MetricsSampleState, type RemoteMetrics } from '../../shared/remote-ops.ts'

export function frames(accept: (body: string) => void) {
  let pending = Buffer.alloc(0)
  let sequence = 1
  return (chunk: Buffer) => {
    if (pending.length + chunk.length > 262144) throw new Error('监控缓冲区已满。')
    pending = Buffer.concat([pending, chunk])
    while (pending.length) {
      const header = Buffer.from(`NOVA_BEGIN ${sequence}\n`)
      if (!header.subarray(0, pending.length).equals(pending.subarray(0, header.length))) throw new Error('监控帧序号异常。')
      const end = Buffer.from(`\nNOVA_END ${sequence}\n`)
      const index = pending.indexOf(end)
      if ((index < 0 ? pending.length : index + end.length) > 131072) throw new Error('监控帧过长。')
      if (index < 0) return
      const body = pending.subarray(header.length, index).toString('utf8')
      pending = pending.subarray(index + end.length)
      sequence++
      accept(body)
    }
  }
}

export function streamCommand(interval: number) {
  if (![3000, 5000, 10000].includes(interval)) throw new Error('无效监控周期。')
  return `sh -c 'n=1; d=0; command -v sleep >/dev/null || exit 125
sys=$(uname -s; uname -r; uname -m; uname -n)
while :; do
  echo "NOVA_BEGIN $n" || exit
  echo "${METRICS_SECTION_PREFIX}UNAME"; echo "$sys"
  echo "${METRICS_SECTION_PREFIX}UPTIME"; cat /proc/uptime 2>/dev/null
  echo "${METRICS_SECTION_PREFIX}LOADAVG"; cat /proc/loadavg 2>/dev/null
  echo "${METRICS_SECTION_PREFIX}STAT"; head -n 1 /proc/stat 2>/dev/null
  echo "${METRICS_SECTION_PREFIX}MEMINFO"; cat /proc/meminfo 2>/dev/null
  echo "${METRICS_SECTION_PREFIX}DF"; if [ "$d" -le 0 ]; then LC_ALL=C df -Pk 2>/dev/null; d=30; else echo NOVA_CACHED; fi
  echo "${METRICS_SECTION_PREFIX}NET"; cat /proc/net/dev 2>/dev/null
  echo; echo "NOVA_END $n" || exit
  if [ "$n" = 1 ]; then t=1; else t=${interval / 1000}; fi
  sleep "$t" || exit 125
  d=$((d-t)); n=$((n+1))
done'`
}

export function startStream(client: Client, interval: number, emit: (metrics: RemoteMetrics) => void, fail: (error: string) => void) {
  let stopped = false
  let retries = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let cancel = () => {}
  function open() {
    let stream: ClientChannel | undefined
    let finished = false
    let previous: MetricsSampleState | undefined
    let disks: RemoteMetrics['disks'] = []
    let code: number | undefined
    let latest: RemoteMetrics | undefined
    let flush: ReturnType<typeof setTimeout> | undefined
    let timer = setTimeout(() => end('监控首帧超时。'), 10000)
    function end(error?: string, retryable = true) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(flush)
      stream?.close()
      stream?.destroy()
      if (!error || stopped) return
      if (retryable && retries < 3) retry = setTimeout(open, 1000 * 2 ** retries++)
      else fail(error)
    }
    cancel = () => end()
    const parse = frames(body => {
      const fields = body.split(METRICS_SECTION_PREFIX).slice(1).map(field => field.split('\n', 1)[0])
      if (fields.join(',') !== 'UNAME,UPTIME,LOADAVG,STAT,MEMINFO,DF,NET') throw new Error('监控字段不完整。')
      const result = parseMetricsOutput(body, Date.now(), previous)
      if (!result.metrics.os || result.metrics.linux && !result.sample.cpu) throw new Error('监控数据异常。')
      previous = result.sample
      if (body.includes(METRICS_SECTION_PREFIX + 'DF\nNOVA_CACHED\n')) result.metrics.disks = disks
      else disks = result.metrics.disks
      latest = result.metrics
      clearTimeout(timer)
      timer = setTimeout(() => end('监控采样超时。'), Math.max(5000, interval * 3))
      flush ??= setTimeout(() => {
        flush = undefined
        if (latest && !finished) emit(latest)
      }, 100)
    })
    try {
      client.exec(streamCommand(interval), (error, channel) => {
        if (finished) { channel?.destroy(); return }
        if (error) { end('服务器未开启 SSH exec 通道。', false); return }
        stream = channel
        channel.stderr.on('error', () => end('监控通道异常。'))
        channel.stderr.resume()
        channel.on('data', (chunk: Buffer) => {
          if (finished) return
          try { parse(chunk) } catch { end('监控数据格式无效。', false) }
        })
        channel.on('exit', (value: number) => { code = value })
        channel.on('error', () => end('监控通道异常。'))
        channel.on('close', () => code === 125 ? end('snapshot', false) : end('监控流已结束。'))
      })
    } catch { end('无法打开监控通道。', false) }
  }
  open()
  return () => { stopped = true; clearTimeout(retry); cancel() }
}
