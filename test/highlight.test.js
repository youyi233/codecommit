import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// The highlighter lives in client.js because the renderer bundle cannot import
// a local module. Pull the marked region out and run it on its own, so the
// lexer is covered by tests instead of only by looking at a screenshot.
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const start = source.indexOf('// #region highlight')
const end = source.indexOf('// #endregion highlight')
const region = source.slice(start, end)

// eslint-disable-next-line no-new-func
const { hlLines, detectLang } = new Function(`${region}\nreturn { hlLines, detectLang }`)()

const types = tokens => tokens.map(token => `${token.t}:${token.v}`)
const textOf = tokens => tokens.map(token => token.v).join('')

test('maps common extensions to a language, and shrugs at the rest', () => {
  assert.equal(detectLang('src/main/java/A/B.java'), 'java')
  assert.equal(detectLang('app/pom.xml'), 'html')
  assert.equal(detectLang('web/index.html'), 'html')
  assert.equal(detectLang('src/a.ts'), 'js')
  assert.equal(detectLang('a.properties'), 'props')
  assert.equal(detectLang('conf/app.yml'), 'yaml')
  assert.equal(detectLang('build.gradle'), 'java')
  assert.equal(detectLang('README.md'), 'md')
  assert.equal(detectLang('LICENSE'), '')
  assert.equal(detectLang('weird.qqq'), '')
})

test('colours java keywords, types, strings and line comments', () => {
  const [line] = hlLines(['  public class Foo extends Bar { // note'], 'java')
  assert.deepEqual(types(line), [
    'plain:  ',
    'kw:public',
    'plain: ',
    'kw:class',
    'plain: ',
    'typ:Foo',
    'plain: ',
    'kw:extends',
    'plain: ',
    'typ:Bar',
    'plain: { ',
    'com:// note',
  ])
})

test('keeps a block comment grey across lines', () => {
  const lines = hlLines(['/* 页面：全部', ' * 涉及我 */', 'int a = 1;'], 'java')
  assert.equal(lines[0][0].t, 'com')
  assert.equal(lines[1].length, 1)
  assert.equal(lines[1][0].t, 'com')
  // The comment closed on line 2, so line 3 is code again.
  assert.deepEqual(types(lines[2]), ['kw:int', 'plain: a = ', 'num:1', 'plain:;'])
})

test('marks annotations, constants, method calls and numbers', () => {
  const [line] = hlLines(['@RestController("shFlow")'], 'java')
  assert.deepEqual(types(line), ['ann:@RestController', 'plain:(', 'str:"shFlow"', 'plain:)'])

  const [constant] = hlLines(['private static final String TAB_ALL = "all";'], 'java')
  const found = types(constant)
  assert.ok(found.includes('kw:private'))
  assert.ok(found.includes('typ:String'))
  assert.ok(found.includes('const:TAB_ALL'))
  assert.ok(found.includes('str:"all"'))

  const [call] = hlLines(['log = LoggerFactory.getLogger(Foo.class);'], 'java')
  assert.ok(types(call).includes('typ:LoggerFactory'))
  assert.ok(types(call).includes('fun:getLogger'))
})

test('every java character ends up in exactly one token', () => {
  const samples = [
    'private static final Logger log = LoggerFactory.getLogger(SHFlowCenterAction.class);',
    '@Override public String toString() { return "x" + 1; }',
    'if (a >= 20 && b != null) { /* 内联 */ }',
    'String s = "带中文 \\"转义\\" 的字符串"; // 尾部注释',
    '',
  ]
  for (const sample of samples) {
    const [tokens] = hlLines([sample], 'java')
    assert.equal(textOf(tokens), sample)
  }
})

test('colours properties and yaml keys, not their values', () => {
  const [prop] = hlLines(['spring.datasource.url=jdbc:kingbase8://a/b'], 'props')
  assert.equal(prop[0].t, 'attr')
  assert.equal(prop[0].v, 'spring.datasource.url')
  assert.equal(textOf(prop), 'spring.datasource.url=jdbc:kingbase8://a/b')

  const [comment] = hlLines(['# 注释'], 'props')
  assert.equal(comment[0].t, 'com')

  const [yaml] = hlLines(['  port: 8080'], 'yaml')
  assert.deepEqual(types(yaml), ['plain:  ', 'attr:port', 'plain:: ', 'num:8080'])
})

test('colours markup tags, attributes and their values', () => {
  const [line] = hlLines(['<bean id="x" class="A.B">'], 'html')
  const found = types(line)
  assert.ok(found.includes('tag:bean'))
  assert.ok(found.includes('attr:id'))
  assert.ok(found.includes('str:"x"'))
  assert.ok(found.includes('attr:class'))
  assert.equal(textOf(line), '<bean id="x" class="A.B">')

  const [comment] = hlLines(['<!-- 说明 -->'], 'html')
  assert.equal(comment[0].t, 'com')

  const [close] = hlLines(['</bean>'], 'html')
  assert.deepEqual(types(close), ['punct:</', 'tag:bean', 'punct:>'])
})

test('colours sql case-insensitively and ignores keywords inside strings', () => {
  const [line] = hlLines(["select * from t where name = 'from'"], 'sql')
  const found = types(line)
  assert.ok(found.includes('kw:select'))
  assert.ok(found.includes('kw:from'))
  assert.ok(found.includes('kw:where'))
  // The literal keeps its colour even though it contains a keyword.
  assert.ok(found.includes("str:'from'"))
})

test('refuses to colour an unknown language or a huge file', () => {
  assert.equal(hlLines(['a = 1'], 'zzz'), null)
  assert.equal(hlLines(['a = 1'], ''), null)
  const big = Array.from({ length: 4001 }, () => 'int a;')
  assert.equal(hlLines(big, 'java'), null)
})

// The renderer places each token by adding up the lengths of the ones before
// it, so a single dropped character would shift every colour on the line.
test('covers every character of a real js source file', () => {
  const lines = source.split('\n').slice(0, 3000)
  const tokens = hlLines(lines, 'js')
  assert.ok(tokens)
  lines.forEach((line, index) => {
    assert.equal(textOf(tokens[index]), line, `line ${index + 1}`)
  })
})

test('colours markdown blocks: heading, list, task box, inline markup', () => {
  const [heading, item] = hlLines(['## 执行', '- [x] 先跑 **预检**，再跑 `sql`'], 'md')
  assert.deepEqual(types(heading), ['punct:##', 'head: 执行'])
  assert.deepEqual(types(item), [
    'kw:-',
    'plain: ',
    'const:[x]',
    'plain: 先跑 ',
    'bold:**预检**',
    'plain:，再跑 ',
    'str:`sql`',
  ])
  assert.equal(textOf(item), '- [x] 先跑 **预检**，再跑 `sql`')
})

test('lexes a labelled fence as its language and keeps quotes as comments', () => {
  const lines = hlLines(['```sql', 'select 1;', '```', '```', 'raw *text*', '```', '> 备注 **别忘**'], 'md')
  assert.equal(textOf(lines[1]), 'select 1;')
  assert.deepEqual(types(lines[1]), ['kw:select', 'plain: ', 'num:1', 'plain:;'])
  assert.deepEqual(types(lines[2]), ['punct:```'])
  // No language on the fence: the block stays literal, markup included.
  assert.deepEqual(types(lines[4]), ['str:raw *text*'])
  assert.deepEqual(types(lines[6]), ['punct:> ', 'com:备注 ', 'bold:**别忘**'])
})

test('does not mistake snake_case for emphasis', () => {
  const [line] = hlLines(['- row_id 与 user_name 拼在一起'], 'md')
  assert.equal(textOf(line), '- row_id 与 user_name 拼在一起')
  assert.ok(!line.some(token => token.t === 'em'))
})

test('covers every character of the project README', async () => {
  const md = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  const tokens = hlLines(lines, 'md')
  lines.forEach((line, index) => {
    assert.equal(textOf(tokens[index]), line, `line ${index + 1}`)
  })
})
