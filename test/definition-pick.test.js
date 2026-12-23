import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Definition picking is UI state in client.js; pull the pure helper region out
// and exercise it against fake lookup results.
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const start = source.indexOf('// #region definition-pick')
const end = source.indexOf('// #endregion definition-pick')
const region = source.slice(start, end)
const { pickDirectDefinition, definitionArity } = new Function(
  `${region}; return { pickDirectDefinition, definitionArity }`,
)()

const REPO = 'D:/repo/zhongzi-mall-component'
const FILE = 'zhongzi-ztb-mall/zhongzi-ztb-mall-service/src/main/java/com/epoint/zhongzi/suppliercertification/SupplierBusinessZoneService.java'
const TEST_FILE = 'zhongzi-ztb-mall/zhongzi-ztb-mall-action/src/test/java/com/epoint/zhongzi/rest/index/service/ETradeSupplierWorkbenchRegression.java'

function method(path, line, preview, repo = REPO) {
  return { repo, path, line, kind: 'method', preview, score: path === FILE ? 111 : 7 }
}

test('a method declared in the open file jumps directly over same-named test overrides', () => {
  const definitions = [
    method(FILE, 275, '    public String currentZone(String danweiguid, boolean formal) {'),
    method(TEST_FILE, 28, '        @Override public String currentZone(String unit, boolean formal) {'),
  ]
  const picked = pickDirectDefinition(definitions, {
    repo: REPO,
    path: FILE,
    word: 'currentZone',
    lineText: '        String stored = normalizeZone(currentZone(danweiguid, formal));',
  })
  assert.equal(picked.line, 275)
})

test('same-file overloads are narrowed by the call-site argument count', () => {
  const definitions = [
    method(FILE, 120, '    public Record findSupplier(String danweiguid) {'),
    method(FILE, 140, '    public Record findSupplier(String danweiguid, boolean formal) {'),
  ]
  const two = pickDirectDefinition(definitions, {
    repo: REPO,
    path: FILE,
    word: 'findSupplier',
    lineText: '        Record row = repository.findSupplier(danweiguid, formal);',
  })
  assert.equal(two.line, 140)
  const one = pickDirectDefinition(definitions, {
    repo: REPO,
    path: FILE,
    word: 'findSupplier',
    lineText: '        Record row = repository.findSupplier(danweiguid);',
  })
  assert.equal(one.line, 120)
})

test('multiple cross-file candidates still need the picker list', () => {
  const definitions = [
    method('src/A.java', 10, '  public void run() {'),
    method('src/B.java', 20, '  public void run() {'),
  ]
  assert.equal(pickDirectDefinition(definitions, {
    repo: REPO,
    path: 'src/Use.java',
    word: 'run',
    lineText: '    run();',
  }), null)
})

test('single definitions, class/field matches and jar files resolve directly', () => {
  const single = [method('src/A.java', 10, '  public void run() {')]
  assert.equal(pickDirectDefinition(single, { repo: REPO, path: 'src/Use.java', word: 'run' }), single[0])

  const field = {
    repo: REPO,
    path: 'src/A.java',
    line: 4,
    kind: 'field',
    preview: '  public static final String KEY = "x";',
  }
  assert.equal(pickDirectDefinition([field, method('src/B.java', 90, '  void KEY() {}')], {
    repo: REPO,
    path: 'src/Use.java',
    word: 'KEY',
  }), field)

  const jarA = { repo: REPO, path: 'demo.jar!/demo/Use.java', jar: 'D:/m2/demo.jar', jarEntry: 'demo/Use.class', line: 8, kind: 'method', preview: '  void run() {' }
  const jarB = { repo: REPO, path: 'demo.jar!/demo/Use.java', jar: 'D:/m2/other.jar', jarEntry: 'demo/Use.class', line: 88, kind: 'method', preview: '  void run() {' }
  assert.equal(pickDirectDefinition([jarA, jarB], {
    repo: REPO,
    path: 'demo.jar!/demo/Use.java',
    jar: 'D:/m2/demo.jar',
    jarEntry: 'demo/Use.class',
    word: 'run',
    lineText: '    run(x);',
  }), jarA)
})

test('definitionArity counts top-level arguments and tolerates nesting', () => {
  assert.equal(definitionArity('  public String currentZone(String danweiguid, boolean formal) {', 'currentZone'), 2)
  assert.equal(definitionArity('  void run() {', 'run'), 0)
  assert.equal(definitionArity('    call(foo(a, b), (c + d));', 'call'), 2)
  assert.equal(definitionArity('    call( );', 'call'), 0)
  assert.equal(definitionArity('    unrelated(foo, bar);', 'call'), -1)
})
