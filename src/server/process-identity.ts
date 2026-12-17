import { randomUUID } from 'node:crypto'
import { validPid, validSignal, type ProcessSignal, type RemoteProcessList } from '../shared/remote-ops.ts'

// Field 22 is the twentieth token after the closing parenthesis. A process name
// may itself contain parentheses or a newline. Reject multiline records.
const readTicks = `ticks() {
  { IFS= read -r row || return 1; if IFS= read -r extra; then return 1; fi; } < "/proc/$pid/stat" 2>/dev/null
  case "$row" in "$pid ("*") "*) ;; *) return 1 ;; esac
  rest=\${row##*") "}
  set -f; set -- $rest
  [ "$#" -ge 20 ] || return 1
  shift 19
  case "$1" in ""|*[!0-9]*) return 1 ;; esac
  tick=$1
}`
export const PROCESS_IDENTITIES = `sh -c 'IFS= read -r boot < /proc/sys/kernel/random/boot_id || exit 125
echo "$boot"
${readTicks}
for f in /proc/[0-9]*/stat; do
  pid=\${f#/proc/}; pid=\${pid%/stat}
  ticks && echo "$pid $tick"
done; exit 0'`

type Identity = { boot: string; tick: string; pid: number }
export function parseIdentities(text: string) {
  const [boot, ...rows] = text.trim().split('\n')
  const result = new Map<number, Identity>()
  if (!boot || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(boot)) return result
  for (const row of rows) {
    const match = /^(\d{1,7}) (\d{1,20})$/.exec(row)
    const pid = Number(match?.[1])
    const tick = match?.[2]
    if (!tick || !validPid(pid) || result.has(pid)) { result.clear(); break }
    result.set(pid, { pid, boot, tick })
  }
  return result
}

export function processReferences() {
  const refs = new Map<string, Identity>()
  let until = 0
  return {
    attach(list: RemoteProcessList, before: string, after: string) {
      refs.clear()
      until = Date.now() + 30000
      const previous = parseIdentities(before)
      const current = parseIdentities(after)
      for (const row of list.processes) {
        const old = previous.get(row.pid)
        const now = current.get(row.pid)
        if (row.pid <= 1 || !old || !now || old.boot !== now.boot || old.tick !== now.tick) continue
        row.reference = randomUUID()
        refs.set(row.reference, now)
      }
    },
    take(reference: string, pid: number, signal: ProcessSignal) {
      const identity = refs.get(reference)
      refs.delete(reference)
      if (!identity || !validSignal(signal) || identity.pid !== pid || pid <= 1 || Date.now() >= until) return null
      return `sh -c 'IFS= read -r boot < /proc/sys/kernel/random/boot_id || exit 125
[ "$boot" = "${identity.boot}" ] || exit 125
${readTicks}
pid=${pid}
ticks || exit 125
[ "$tick" = "${identity.tick}" ] || exit 125
kill -${signal} ${pid}'`
    },
  }
}
