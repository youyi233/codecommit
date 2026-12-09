function isMarker(line, marker) {
  return String(line).replace(/\r$/, '').startsWith(marker)
}

function normalizeText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function markerLabel(line, marker) {
  return String(line).replace(/\r$/, '').slice(marker.length).trim()
}

/**
 * Parse one working-tree file with Git/SVN conflict markers.
 * Returns 1-based line ranges so the UI can show real file coordinates.
 */
export function parseConflicts(text) {
  const normalized = normalizeText(text)
  const lines = normalized.split('\n')
  const blocks = []
  let index = 0

  while (index < lines.length) {
    if (!isMarker(lines[index], '<<<<<<<')) {
      index += 1
      continue
    }

    const start = index
    let base = -1
    let separator = -1
    let end = -1
    let cursor = start + 1
    for (; cursor < lines.length; cursor += 1) {
      if (base === -1 && isMarker(lines[cursor], '|||||||')) {
        base = cursor
        continue
      }
      if (separator === -1 && isMarker(lines[cursor], '=======')) {
        separator = cursor
        continue
      }
      if (separator !== -1 && isMarker(lines[cursor], '>>>>>>>')) {
        end = cursor
        break
      }
    }

    if (separator === -1 || end === -1) {
      index = start + 1
      continue
    }

    const oursEnd = base === -1 ? separator : base
    const block = {
      index: blocks.length,
      startLine: start + 1,
      endLine: end + 1,
      oursStartLine: start + 2,
      oursEndLine: oursEnd,
      baseStartLine: base === -1 ? null : base + 2,
      baseEndLine: base === -1 ? null : separator,
      theirsStartLine: separator + 2,
      theirsEndLine: end,
      labels: {
        ours: markerLabel(lines[start], '<<<<<<<'),
        base: base === -1 ? '' : markerLabel(lines[base], '|||||||'),
        theirs: markerLabel(lines[end], '>>>>>>>'),
      },
      ours: lines.slice(start + 1, oursEnd),
      base: base === -1 ? null : lines.slice(base + 1, separator),
      theirs: lines.slice(separator + 1, end),
    }
    if (block.oursStartLine > block.oursEndLine) block.oursStartLine = block.oursEndLine
    if (block.theirsStartLine > block.theirsEndLine) block.theirsStartLine = block.theirsEndLine
    blocks.push(block)
    index = end + 1
  }

  const hadCrlf = /\r\n/.test(String(text ?? ''))
  return {
    text: normalized,
    lines,
    blocks,
    hadCrlf,
    hasMarkers: blocks.length > 0 || lines.some(line =>
      isMarker(line, '<<<<<<<') || isMarker(line, '>>>>>>>')),
  }
}

export function hasConflictMarkers(text) {
  return String(text ?? '').split(/\r?\n/).some(line =>
    isMarker(line, '<<<<<<<') || isMarker(line, '>>>>>>>'))
}

function replacementFor(block, choice) {
  const kind = choice?.choice || 'ours'
  if (kind === 'ours') return block.ours
  if (kind === 'theirs') return block.theirs
  if (kind === 'both') return [...block.ours, ...block.theirs]
  if (kind === 'custom') {
    const custom = normalizeText(choice?.text ?? '')
    return custom.split('\n')
  }
  throw new Error(`未知的冲突处理方式：${kind}`)
}

/**
 * Apply one choice per conflict block. Choices are keyed by block index.
 * Blocks are replaced bottom-up so earlier line numbers stay valid.
 */
export function applyConflictChoices(text, choices = [], options = {}) {
  const parsed = parseConflicts(text)
  if (parsed.blocks.length === 0) {
    throw new Error('这个文件里没有可解析的文本冲突块。')
  }
  const requireAll = options.requireAll !== false
  const byIndex = new Map()
  for (const choice of Array.isArray(choices) ? choices : []) {
    const index = Number(choice?.index)
    if (Number.isInteger(index)) byIndex.set(index, choice)
  }

  if (requireAll) {
    const missing = parsed.blocks.filter(block => !byIndex.has(block.index))
    if (missing.length > 0) {
      throw new Error(`还有 ${missing.length} 处冲突没有选择处理方式。`)
    }
  }

  const lines = [...parsed.lines]
  for (let i = parsed.blocks.length - 1; i >= 0; i -= 1) {
    const block = parsed.blocks[i]
    const choice = byIndex.get(block.index)
    if (!choice) continue
    const replacement = replacementFor(block, choice)
    lines.splice(block.startLine - 1, block.endLine - block.startLine + 1, ...replacement)
  }

  let result = lines.join('\n')
  if (parsed.hadCrlf) result = result.replace(/\n/g, '\r\n')
  return {
    content: result,
    blocks: parsed.blocks,
    remainingMarkers: hasConflictMarkers(result),
  }
}

export function conflictSummary(parsed) {
  return parsed.blocks.map(block => ({
    index: block.index,
    startLine: block.startLine,
    endLine: block.endLine,
    oursLines: block.ours.length,
    theirsLines: block.theirs.length,
    baseLines: block.base?.length ?? 0,
    labels: block.labels,
  }))
}
