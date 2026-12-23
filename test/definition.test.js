import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { definitionInternals, findDefinitions } from '../lib/definition.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

async function makeRepo() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-definition-'))
  await mkdir(join(root, 'src'), { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'src', 'Config.java'), [
    'package demo;',
    'public class Config {',
    '  public static final String VALUE = "x";',
    '  public static Config getInstance() { return null; }',
    '}',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(root, 'src', 'Use.java'), [
    'class Use {',
    '  void run() {',
    '    Config.getInstance();',
    '    String value = Config.VALUE;',
    '  }',
    '}',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(root, 'src', 'SpecialThing.java'), '// no class declaration\n', 'utf8')
  // Windows working copies keep CRLF, and `git grep` echoes the CR before the
  // newline; every match must still be parsed.
  await writeFile(join(root, 'src', 'WindowsStyle.java'), [
    'class WindowsStyle {',
    '  void call() {',
    '    helper();',
    '  }',
    '  void helper() {',
    '    return;',
    '  }',
    '}',
    '',
  ].join('\r\n'), 'utf8')
  git(root, 'add', '--', 'src')
  git(root, 'commit', '-m', 'initial')
  return root
}

test('classifies common declaration forms', () => {
  assert.equal(definitionInternals.classify('Config', 'public class Config {')?.kind, 'class')
  assert.equal(definitionInternals.classify('getInstance', 'public static Config getInstance() {')?.kind, 'method')
  assert.equal(definitionInternals.classify('VALUE', 'public static final String VALUE = "x";')?.kind, 'field')
  assert.equal(definitionInternals.classify('load', 'export function load() {')?.kind, 'function')
  assert.equal(definitionInternals.classify('count', 'const count = 1;')?.kind, 'variable')
  assert.equal(definitionInternals.classify('LIMIT', '#define LIMIT 10')?.kind, 'define')
  // Interface / package-private methods have no modifier prefix.
  assert.equal(definitionInternals.classify('handle', 'String handle(String id);')?.kind, 'method')
  assert.equal(definitionInternals.classify('handle', 'void handle(String id) throws IOException {')?.kind, 'method')
  assert.equal(definitionInternals.classify('handle', 'return handle(id);'), null)
  assert.equal(definitionInternals.classify('handle', 'new Handler(handle(id));'), null)
})

test('finds class, method, and field definitions in a Java repository', async () => {
  const root = await makeRepo()
  try {
    const repos = [{ path: root, kind: 'git' }]
    const context = { repos, currentRepo: root, currentPath: 'src/Use.java', line: 3 }

    const cls = await findDefinitions({ ...context, word: 'Config' })
    assert.equal(cls.scope, 'repo')
    assert.equal(cls.definitions[0].path, 'src/Config.java')
    assert.equal(cls.definitions[0].line, 2)
    assert.equal(cls.definitions[0].kind, 'class')

    const method = await findDefinitions({ ...context, word: 'getInstance' })
    assert.equal(method.definitions[0].path, 'src/Config.java')
    assert.equal(method.definitions[0].line, 4)
    assert.equal(method.definitions[0].kind, 'method')

    const field = await findDefinitions({ ...context, word: 'VALUE' })
    assert.equal(field.definitions[0].path, 'src/Config.java')
    assert.equal(field.definitions[0].line, 3)
    assert.equal(field.definitions[0].kind, 'field')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('finds declarations in CRLF files', async () => {
  const root = await makeRepo()
  try {
    const result = await findDefinitions({
      repos: [{ path: root, kind: 'git' }],
      currentRepo: root,
      currentPath: 'src/WindowsStyle.java',
      line: 3,
      word: 'helper',
    })
    assert.equal(result.definitions[0].path, 'src/WindowsStyle.java')
    assert.equal(result.definitions[0].line, 5)
    assert.equal(result.definitions[0].kind, 'method')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('falls back to a file with the identifier name', async () => {
  const root = await makeRepo()
  try {
    const result = await findDefinitions({
      repos: [{ path: root, kind: 'git' }],
      currentRepo: root,
      currentPath: 'src/Use.java',
      line: 1,
      word: 'SpecialThing',
    })
    assert.equal(result.definitions[0].path, 'src/SpecialThing.java')
    assert.equal(result.definitions[0].kind, 'file')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
