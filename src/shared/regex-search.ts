export type SearchPoint = { line: number; offset: number }
export type RegexSearchRequest = { lines: string[]; query: string; caseSensitive: boolean; previous: boolean; anchor: SearchPoint }
export type RegexSearchResult = { match: { line: number; start: number; end: number } | null; invalid?: true }

// Called only in a terminable worker in the application, never on the renderer thread.
export function matchRegex({ lines, query, caseSensitive, previous, anchor }: RegexSearchRequest): RegexSearchResult {
  let regex: RegExp
  try { regex = new RegExp(query, caseSensitive ? 'gu' : 'giu') } catch { return { match: null, invalid: true } }
  if (!lines.length) return { match: null }
  const scanLine = (line: number, filter: (start: number) => boolean, pickLast: boolean) => {
    const text = lines[line] ?? ''
    regex.lastIndex = 0
    let foundMatch: RegexSearchResult['match'] = null
    for (const found of text.matchAll(regex)) {
      // Zero-width assertions do not select terminal cells.
      if (!found[0].length || !filter(found.index)) continue
      foundMatch = { line, start: found.index, end: found.index + found[0].length }
      if (!pickLast) return foundMatch
    }
    return foundMatch
  }
  if (!previous) {
    const startLine = Math.max(0, Math.min(anchor.line, lines.length))
    for (let line = startLine; line < lines.length; line++) {
      const match = scanLine(line, (start) => line > anchor.line || start >= anchor.offset, false)
      if (match) return { match }
    }
    const wrapEnd = Math.min(startLine, lines.length - 1)
    for (let line = 0; line <= wrapEnd; line++) {
      const match = scanLine(line, () => true, false)
      if (match) return { match }
    }
    return { match: null }
  }
  const startLine = Math.min(anchor.line, lines.length - 1)
  for (let line = startLine; line >= 0; line--) {
    const match = scanLine(line, (start) => line < anchor.line || start < anchor.offset, true)
    if (match) return { match }
  }
  for (let line = lines.length - 1; line >= Math.max(0, startLine); line--) {
    const match = scanLine(line, () => true, true)
    if (match) return { match }
  }
  return { match: null }
}
