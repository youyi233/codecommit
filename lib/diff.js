// Line-level diff for the AI merge preview. The plugin has no dependency budget,
// so this is a trimmed LCS table rather than a port of jsdiff: strip the common
// head and tail, then compare only the changed middle. Conflict files are a few
// hundred lines, which keeps the table small; for pathological inputs we degrade
// to a whole-block replace instead of allocating a table that would hang the host.

function toLines(text) {
  const value = String(text ?? '')
  if (value === '') return []
  return value.split('\n').map(line => line.replace(/\r$/, ''))
}

function middleDiff(a, b, maxCells) {
  if (a.length === 0) return b.map(text => ({ kind: 'add', text }))
  if (b.length === 0) return a.map(text => ({ kind: 'del', text }))
  if (a.length * b.length > maxCells) {
    return [
      ...a.map(text => ({ kind: 'del', text })),
      ...b.map(text => ({ kind: 'add', text })),
    ]
  }

  const n = a.length
  const m = b.length
  const width = m + 1
  const table = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    const rowBase = i * width
    const nextBase = rowBase + width
    for (let j = m - 1; j >= 0; j -= 1) {
      table[rowBase + j] = a[i] === b[j]
        ? table[nextBase + j + 1] + 1
        : Math.max(table[nextBase + j], table[rowBase + j + 1])
    }
  }

  const ops = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'ctx', text: a[i] })
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ kind: 'del', text: a[i] })
      i += 1
    } else {
      ops.push({ kind: 'add', text: b[j] })
      j += 1
    }
  }
  while (i < n) {
    ops.push({ kind: 'del', text: a[i] })
    i += 1
  }
  while (j < m) {
    ops.push({ kind: 'add', text: b[j] })
    j += 1
  }
  return ops
}

/**
 * Compare two texts line by line.
 *
 * `line` is the line number in the *new* text, so a deleted line has none.
 */
export function buildLineDiff(before, after, options = {}) {
  const maxCells = options.maxCells ?? 4_000_000
  const a = toLines(before)
  const b = toLines(after)

  let start = 0
  const shortest = Math.min(a.length, b.length)
  while (start < shortest && a[start] === b[start]) start += 1

  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }

  const rows = []
  let line = 1
  for (let i = 0; i < start; i += 1) {
    rows.push({ kind: 'ctx', text: a[i], line })
    line += 1
  }
  for (const op of middleDiff(a.slice(start, endA), b.slice(start, endB), maxCells)) {
    if (op.kind === 'del') {
      rows.push({ kind: 'del', text: op.text, line: null })
    } else {
      rows.push({ kind: op.kind, text: op.text, line })
      line += 1
    }
  }
  for (let i = endA; i < a.length; i += 1) {
    rows.push({ kind: 'ctx', text: a[i], line })
    line += 1
  }

  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.kind === 'add') added += 1
    else if (row.kind === 'del') removed += 1
  }
  return { rows, added, removed }
}
