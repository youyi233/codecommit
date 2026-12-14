// Line-level diff helpers. The plugin has no dependency budget, so everything
// here is hand-rolled rather than a port of jsdiff.
//
// Two shapes exist:
//   * linear rows - one entry per line, used by the AI merge preview, which
//     compares two in-memory texts;
//   * side-by-side rows - one entry per *line pair*, with a `left` and a `right`
//     cell, used by the panel's diff viewer.
//
// `parsePatch` turns a unified patch (git diff / git show / svn diff) into the
// second shape, because the UI shows every diff the same way now.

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
 * `oldLine` / `newLine` are the line numbers on each side; `line` is kept as an
 * alias of `newLine` so a deleted row still has none.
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
  let oldLine = 1
  let newLine = 1
  for (let i = 0; i < start; i += 1) {
    rows.push({ kind: 'ctx', text: a[i], oldLine, newLine, line: newLine })
    oldLine += 1
    newLine += 1
  }
  for (const op of middleDiff(a.slice(start, endA), b.slice(start, endB), maxCells)) {
    if (op.kind === 'del') {
      rows.push({ kind: 'del', text: op.text, oldLine, newLine: null, line: null })
      oldLine += 1
    } else if (op.kind === 'add') {
      rows.push({ kind: 'add', text: op.text, oldLine: null, newLine, line: newLine })
      newLine += 1
    } else {
      rows.push({ kind: 'ctx', text: op.text, oldLine, newLine, line: newLine })
      oldLine += 1
      newLine += 1
    }
  }
  for (let i = endA; i < a.length; i += 1) {
    rows.push({ kind: 'ctx', text: a[i], oldLine, newLine, line: newLine })
    oldLine += 1
    newLine += 1
  }

  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.kind === 'add') added += 1
    else if (row.kind === 'del') removed += 1
  }
  return { rows, added, removed }
}

// A run of removed lines followed by a run of added lines is what a rewrite
// looks like in a patch. Pairing them row by row is how IDEA presents it: the
// reader sees "this line became that line" instead of two drifting columns.
function pairRows(items) {
  const out = []
  let index = 0
  while (index < items.length) {
    const item = items[index]
    if (item.kind !== 'del') {
      out.push(item)
      index += 1
      continue
    }
    const dels = []
    const adds = []
    while (index < items.length && items[index].kind === 'del') {
      dels.push(items[index])
      index += 1
    }
    while (index < items.length && items[index].kind === 'add') {
      adds.push(items[index])
      index += 1
    }
    const pairs = Math.min(dels.length, adds.length)
    for (let k = 0; k < pairs; k += 1) {
      out.push({ kind: 'change', left: dels[k].left, right: adds[k].right })
    }
    for (let k = pairs; k < dels.length; k += 1) out.push(dels[k])
    for (let k = pairs; k < adds.length; k += 1) out.push(adds[k])
  }
  return out
}

/** Turn linear rows (buildLineDiff output) into side-by-side rows. */
export function toSideBySide(rows) {
  const items = []
  for (const row of rows) {
    if (row.kind === 'skip') {
      items.push(row)
    } else if (row.kind === 'ctx') {
      items.push({
        kind: 'ctx',
        left: { no: row.oldLine ?? null, text: row.text },
        right: { no: row.newLine ?? null, text: row.text },
      })
    } else if (row.kind === 'add') {
      items.push({ kind: 'add', left: null, right: { no: row.newLine ?? null, text: row.text } })
    } else if (row.kind === 'del') {
      items.push({ kind: 'del', left: { no: row.oldLine ?? null, text: row.text }, right: null })
    }
  }
  return pairRows(items)
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

// `--- a/src/x.js` -> `src/x.js`; `--- src/x.js\t(revision 12)` -> `src/x.js`.
function patchPath(value) {
  const text = String(value ?? '').trim()
  if (!text || text === '/dev/null') return null
  const withoutStamp = text.split('\t')[0].trim()
  if (!withoutStamp || withoutStamp === '/dev/null') return null
  return withoutStamp.replace(/^[ab]\//, '')
}

function buildHunkRows(raw, oldStart, newStart) {
  const items = []
  let oldNo = oldStart === 0 ? 1 : oldStart
  let newNo = newStart === 0 ? 1 : newStart
  let oldUsed = 0
  let newUsed = 0
  for (const entry of raw) {
    if (entry.sign === '\\') {
      // "\ No newline at end of file" belongs to the line above it.
      const last = items[items.length - 1]
      if (last?.left) last.left.noNewline = true
      if (last?.right) last.right.noNewline = true
      continue
    }
    if (entry.sign === ' ') {
      items.push({
        kind: 'ctx',
        left: { no: oldNo, text: entry.text },
        right: { no: newNo, text: entry.text },
      })
      oldNo += 1
      newNo += 1
      oldUsed += 1
      newUsed += 1
    } else if (entry.sign === '-') {
      items.push({ kind: 'del', left: { no: oldNo, text: entry.text }, right: null })
      oldNo += 1
      oldUsed += 1
    } else {
      items.push({ kind: 'add', left: null, right: { no: newNo, text: entry.text } })
      newNo += 1
      newUsed += 1
    }
  }
  return { rows: pairRows(items), oldUsed, newUsed }
}

/**
 * Parse a unified patch into per-file side-by-side rows.
 *
 * Handles multi-file patches (the commit detail pane shows one), added and
 * deleted files, renames, and patches truncated mid-hunk by the byte clamp.
 */
export function parsePatch(text, options = {}) {
  const maxLines = options.maxLines ?? 60_000
  // A Windows checkout hands us CRLF patches: svn always, and git whenever the
  // file itself is CRLF. A stray `\r` ends the line for `.` (it is a line
  // terminator), so the anchored `@@` header below stops matching and the whole
  // patch parses as "no changes". Normalize first.
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

  const files = []
  let file = null
  let hunk = null
  let expectOld = 1
  let expectNew = 1
  let truncated = false

  const startFile = () => {
    file = {
      oldPath: null,
      newPath: null,
      status: 'modified',
      meta: [],
      rows: [],
      added: 0,
      removed: 0,
      binary: false,
      properties: false,
    }
    files.push(file)
    expectOld = 1
    expectNew = 1
  }

  const closeHunk = () => {
    if (!hunk) return
    if (!file) startFile()
    const built = buildHunkRows(hunk.raw, hunk.oldStart, hunk.newStart)
    const skipped = Math.max(0, hunk.oldStart - expectOld, hunk.newStart - expectNew)
    if (skipped > 0) file.rows.push({ kind: 'skip', count: skipped, left: null, right: null })
    for (const row of built.rows) {
      file.rows.push(row)
      if (row.kind === 'add' || row.kind === 'change') file.added += 1
      if (row.kind === 'del' || row.kind === 'change') file.removed += 1
    }
    expectOld = hunk.oldStart + built.oldUsed
    expectNew = hunk.newStart + built.newUsed
    hunk = null
  }

  for (const line of lines) {
    if (file && file.rows.length + (hunk ? hunk.raw.length : 0) > maxLines) {
      truncated = true
      break
    }

    const header = HUNK_HEADER.exec(line)
    if (header) {
      closeHunk()
      if (!file) startFile()
      hunk = {
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        section: (header[5] || '').trim(),
        raw: [],
      }
      continue
    }

    if (hunk) {
      const sign = line[0]
      if (sign === ' ' || sign === '-' || sign === '+' || sign === '\\') {
        hunk.raw.push({ sign, text: line.slice(1) })
        continue
      }
      // Anything else ends the hunk: a blank line after the payload, or the
      // next file header.
      closeHunk()
      if (line === '') continue
    }

    // svn has no `diff --git` preamble: it opens each entry with `Index:`. Both
    // of the note-only shapes below are svn's, and without them a changed jar
    // (or a file whose only change is svn:ignore) parsed as "no patch at all".
    if (line.startsWith('Index: ')) {
      closeHunk()
      startFile()
      file.oldPath = patchPath(line.slice(7))
      file.newPath = file.oldPath
      file.meta.push(line)
      continue
    }

    if (line.startsWith('Cannot display: file marked as a binary type')) {
      if (!file) startFile()
      file.binary = true
      file.meta.push(line)
      continue
    }

    if (line.startsWith('Property changes on: ')) {
      closeHunk()
      if (!file) startFile()
      file.properties = true
      file.meta.push(line)
      continue
    }

    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ')) {
      closeHunk()
      startFile()
      file.meta.push(line)
      continue
    }

    if (line.startsWith('--- ')) {
      closeHunk()
      if (!file) startFile()
      file.oldPath = patchPath(line.slice(4))
      continue
    }

    if (line.startsWith('+++ ')) {
      if (!file) startFile()
      file.newPath = patchPath(line.slice(4))
      if (file.oldPath === null && file.newPath !== null) file.status = 'added'
      if (file.newPath === null) file.status = 'deleted'
      continue
    }

    if (!file) continue

    if (line.startsWith('new file mode')) {
      file.status = 'added'
      file.meta.push(line)
    } else if (line.startsWith('deleted file mode')) {
      file.status = 'deleted'
      file.meta.push(line)
    } else if (line.startsWith('rename from') || line.startsWith('rename to')) {
      file.status = 'renamed'
      file.meta.push(line)
    } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      file.binary = true
      file.meta.push(line)
    } else if (/^(index |old mode |new mode |similarity index |dissimilarity index |copy from |copy to )/.test(line)) {
      file.meta.push(line)
    }
  }
  closeHunk()

  let added = 0
  let removed = 0
  for (const entry of files) {
    added += entry.added
    removed += entry.removed
  }
  return {
    files: files.filter(entry => entry.rows.length > 0 || entry.binary || entry.meta.length > 0),
    added,
    removed,
    empty: files.every(entry => entry.rows.length === 0 && !entry.binary && !entry.properties),
    truncated,
  }
}
