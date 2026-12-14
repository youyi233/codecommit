import test from 'node:test'
import assert from 'node:assert/strict'
import { buildLineDiff, parsePatch, toSideBySide } from '../lib/diff.js'

const patch = (...lines) => lines.join('\n')

const kinds = rows => rows.map(row => row.kind)
const textOf = cell => (cell ? cell.text : null)
const noOf = cell => (cell ? cell.no : null)

test('pairs a removed run with the added run into change rows', () => {
  const parsed = parsePatch(patch(
    'diff --git a/src/a.js b/src/a.js',
    'index 1111111..2222222 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,4 +1,5 @@',
    ' ctx1',
    '-old',
    '+new',
    '+extra',
    ' ctx2',
    ' ctx3',
  ))
  assert.equal(parsed.files.length, 1)
  const file = parsed.files[0]
  assert.equal(file.oldPath, 'src/a.js')
  assert.equal(file.newPath, 'src/a.js')
  assert.equal(file.status, 'modified')
  assert.deepEqual(kinds(file.rows), ['ctx', 'change', 'add', 'ctx', 'ctx'])
  // The change row keeps both numbers, so the reader can jump to either side.
  assert.deepEqual([noOf(file.rows[1].left), noOf(file.rows[1].right)], [2, 2])
  assert.equal(textOf(file.rows[1].left), 'old')
  assert.equal(textOf(file.rows[1].right), 'new')
  assert.deepEqual([noOf(file.rows[2].left), noOf(file.rows[2].right)], [null, 3])
  assert.equal(file.added, 2)
  assert.equal(file.removed, 1)
  assert.deepEqual([parsed.added, parsed.removed], [2, 1])
})

test('numbers both sides across hunks and reports the hidden lines between them', () => {
  const parsed = parsePatch(patch(
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+B',
    ' c',
    '@@ -10,2 +10,3 @@',
    ' j',
    '+k',
    ' l',
  ))
  const rows = parsed.files[0].rows
  // 3 lines were used by the first hunk, so lines 4..9 are not in the patch.
  const skipped = rows.find(row => row.kind === 'skip')
  assert.equal(skipped?.count, 6)
  assert.equal(rows.indexOf(skipped), 3)
  const last = rows[rows.length - 1]
  assert.equal(noOf(last.left), 11)
  assert.equal(noOf(last.right), 12)
})

test('an added file starts with an empty left side and the added status', () => {
  const parsed = parsePatch(patch(
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1,2 @@',
    '+one',
    '+two',
  ))
  const file = parsed.files[0]
  assert.equal(file.oldPath, null)
  assert.equal(file.newPath, 'new.txt')
  assert.equal(file.status, 'added')
  assert.deepEqual(kinds(file.rows), ['add', 'add'])
  assert.equal(file.rows[0].left, null)
  assert.deepEqual([noOf(file.rows[0].right), noOf(file.rows[1].right)], [1, 2])
})

test('a deleted file keeps its rows on the left only', () => {
  const parsed = parsePatch(patch(
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-one',
    '-two',
  ))
  const file = parsed.files[0]
  assert.equal(file.status, 'deleted')
  assert.equal(file.newPath, null)
  assert.deepEqual(kinds(file.rows), ['del', 'del'])
  assert.deepEqual([noOf(file.rows[0].left), noOf(file.rows[1].left)], [1, 2])
})

test('splits a multi-file commit patch and keeps rename metadata', () => {
  const parsed = parsePatch(patch(
    'diff --git a/src/one.js b/src/one.js',
    '--- a/src/one.js',
    '+++ b/src/one.js',
    '@@ -1,1 +1,1 @@',
    '-a',
    '+b',
    'diff --git a/src/old.js b/src/new.js',
    'similarity index 100%',
    'rename from src/old.js',
    'rename to src/new.js',
    'diff --git a/src/three.js b/src/three.js',
    '--- a/src/three.js',
    '+++ b/src/three.js',
    '@@ -2,1 +2,1 @@',
    '-x',
    '+y',
  ))
  assert.equal(parsed.files.length, 3)
  assert.equal(parsed.files[1].status, 'renamed')
  assert.deepEqual(parsed.files[1].rows, [])
  assert.equal(parsed.files[1].meta.includes('rename from src/old.js'), true)
  // Line 1 of the last file is outside the hunk, so it stays hidden.
  assert.deepEqual(kinds(parsed.files[2].rows), ['skip', 'change'])
  assert.deepEqual([parsed.added, parsed.removed], [2, 2])
})

test('tolerates an svn diff header and its timestamp columns', () => {
  const parsed = parsePatch(patch(
    'Index: src/a.js',
    '===================================================================',
    '--- src/a.js\t(revision 12)',
    '+++ src/a.js\t(working copy)',
    '@@ -1,2 +1,2 @@',
    ' a',
    '-b',
    '+B',
  ))
  assert.equal(parsed.files.length, 1)
  assert.equal(parsed.files[0].oldPath, 'src/a.js')
  assert.equal(parsed.files[0].newPath, 'src/a.js')
  assert.deepEqual(kinds(parsed.files[0].rows), ['ctx', 'change'])
})

test('marks the line that has no trailing newline without losing it', () => {
  const parsed = parsePatch(patch(
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,2 +1,2 @@',
    ' a',
    '-b',
    '\\ No newline at end of file',
    '+B',
    '\\ No newline at end of file',
  ))
  const row = parsed.files[0].rows[1]
  assert.equal(row.kind, 'change')
  assert.equal(row.left.noNewline, true)
  assert.equal(row.right.noNewline, true)
})

test('an empty or non-patch text produces no files', () => {
  assert.deepEqual(parsePatch('').files, [])
  assert.equal(parsePatch('').empty, true)
  assert.equal(parsePatch('not a patch at all').empty, true)
})

test('keeps a truncated trailing hunk instead of dropping the file', () => {
  const parsed = parsePatch(patch(
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -5,3 +5,3 @@',
    ' a',
    '-b',
  ))
  assert.equal(parsed.files.length, 1)
  const rows = parsed.files[0].rows
  // The hunk starts at line 5, so the first four lines are not in the payload.
  assert.deepEqual(kinds(rows), ['skip', 'ctx', 'del'])
  assert.equal(noOf(rows[1].left), 5)
})

test('toSideBySide reuses the linear rows and pairs del with add', () => {
  const diff = buildLineDiff('a\nb\nc', 'a\nB\nc')
  const side = toSideBySide(diff.rows)
  assert.deepEqual(side.map(row => row.kind), ['ctx', 'change', 'ctx'])
  assert.deepEqual([noOf(side[1].left), noOf(side[1].right)], [2, 2])
  assert.equal(textOf(side[1].left), 'b')
  assert.equal(textOf(side[1].right), 'B')
})

test('buildLineDiff carries both line numbers so either side can be shown', () => {
  const diff = buildLineDiff('x\ny', 'x\nnew1\nnew2\ny')
  const added = diff.rows.filter(row => row.kind === 'add')
  assert.deepEqual(added.map(row => [row.oldLine, row.newLine, row.line]), [
    [null, 2, 2],
    [null, 3, 3],
  ])
  const ctx = diff.rows.filter(row => row.kind === 'ctx')
  assert.deepEqual(ctx.map(row => [row.oldLine, row.newLine]), [[1, 1], [2, 4]])
})

test('parses a CRLF patch instead of reporting no changes', () => {
  // svn on Windows always emits CRLF, and git does too for CRLF files. A
  // trailing `\r` used to defeat the anchored `@@` header, so every hunk was
  // skipped and the viewer claimed the file matched the index.
  const text = patch(
    'Index: WEB-INF/classes/app.properties',
    '===================================================================',
    '--- WEB-INF/classes/app.properties\t(revision 9425)',
    '+++ WEB-INF/classes/app.properties\t(working copy)',
    '@@ -36,3 +36,3 @@',
    ' keep',
    '-a=1',
    '+a=2',
    ' ',
  ).replace(/\n/g, '\r\n')

  const parsed = parsePatch(text)
  assert.equal(parsed.empty, false)
  assert.equal(parsed.files.length, 1)
  assert.equal(parsed.added, 1)
  assert.equal(parsed.removed, 1)
  const change = parsed.files[0].rows.find(row => row.kind === 'change')
  assert.equal(change.left.text, 'a=1')
  assert.equal(change.right.text, 'a=2')
})

test('a changed jar is a binary file, not an empty patch', () => {
  // svn prints no hunks for a binary file, only this note. It used to parse as
  // "no changes", which is how a modified jar ended up claiming to match.
  const parsed = parsePatch([
    'Index: WEB-INF/lib/app-1.0.jar',
    '===================================================================',
    'Cannot display: file marked as a binary type.',
    'svn:mime-type = application/octet-stream',
    '',
  ].join('\r\n'))

  assert.equal(parsed.empty, false)
  assert.equal(parsed.files.length, 1)
  assert.equal(parsed.files[0].binary, true)
  assert.equal(parsed.files[0].newPath, 'WEB-INF/lib/app-1.0.jar')
})

test('an svn property-only patch is not reported as identical', () => {
  const parsed = parsePatch([
    'Index: src/app.properties',
    '===================================================================',
    'Property changes on: src/app.properties',
    '___________________________________________________________________',
    'Added: svn:ignore',
    '## -0,0 +1 ##',
    '+target',
    '',
  ].join('\r\n'))

  assert.equal(parsed.empty, false)
  assert.equal(parsed.files[0].properties, true)
  assert.equal(parsed.files[0].binary, false)
})
