import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { findJarDefinitions, jarInternals, readZipEntry, readZipIndex } from '../lib/jar-source.js'

// Minimal zip writer (stored/deflated entries, no zip64) so the tests do not
// depend on the JDK's jar tool being installed.
function buildZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.from(entry.data)
    const method = entry.store ? 0 : 8
    const body = method === 0 ? raw : deflateRawSync(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, body)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt32LE(20, 4)
    cd.writeUInt32LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(0, 16)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)
    offset += local.length + name.length + body.length
  }
  const cdBuffer = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, cdBuffer, eocd])
}

test('reads class entries from a jar without loading the whole archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-jar-'))
  try {
    const jar = join(root, 'demo.jar')
    await writeFile(jar, buildZip([
      { name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n' },
      { name: 'com/demo/Stored.class', data: 'STORED-BYTES', store: true },
      { name: 'com/demo/Deflated.class', data: 'DEFLATED-CONTENT-'.repeat(20) },
    ]))
    const index = await readZipIndex(jar)
    assert.deepEqual([...index.keys()].sort(), ['com/demo/Deflated.class', 'com/demo/Stored.class'])
    assert.equal((await readZipEntry(jar, index.get('com/demo/Stored.class'))).toString('utf8'), 'STORED-BYTES')
    assert.equal(
      (await readZipEntry(jar, index.get('com/demo/Deflated.class'))).toString('utf8'),
      'DEFLATED-CONTENT-'.repeat(20),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolves the receiver class for a method from the call line, imports and locals', () => {
  const fileText = [
    'import com.epoint.UserUtil;',
    'class Demo {',
    '  void run() {',
    '    UserUtil user = new UserUtil();',
    '    FrameLesseeContextManager.initSkipFlagWithoutWeb(null);',
    '    user.getDanWeiGuidFromCookie(request);',
    '  }',
    '}',
  ].join('\n')
  const staticCandidates = jarInternals.classCandidates('initSkipFlagWithoutWeb', {
    line: 5,
    lineText: '    FrameLesseeContextManager.initSkipFlagWithoutWeb(null);',
    fileText,
  })
  assert.deepEqual(staticCandidates[0], { simple: 'FrameLesseeContextManager', fqcn: '' })

  const varCandidates = jarInternals.classCandidates('getDanWeiGuidFromCookie', {
    line: 6,
    lineText: '    user.getDanWeiGuidFromCookie(request);',
    fileText,
  })
  assert.deepEqual(varCandidates[0], { simple: 'UserUtil', fqcn: 'com.epoint.UserUtil' })

  const classCandidates = jarInternals.classCandidates('ExternalThing', { line: 1, fileText })
  assert.deepEqual(classCandidates, [{ simple: 'ExternalThing', fqcn: '' }])
  assert.deepEqual(jarInternals.classCandidates('lowercaseword', { line: 1, fileText }), [])
})

test('resolves this calls and bare calls to the current class', () => {
  const fileText = [
    'package demo;',
    'public class Api {',
    '  void a() {',
    '    this.refresh();',
    '    refresh();',
    '  }',
    '  public void refresh() {}',
    '}',
  ].join('\n')
  assert.deepEqual(
    jarInternals.classCandidates('refresh', { line: 4, lineText: '    this.refresh();', fileText }),
    [{ simple: 'Api', fqcn: '' }],
  )
  assert.deepEqual(
    jarInternals.classCandidates('refresh', { line: 5, lineText: '    refresh();', fileText }),
    [{ simple: 'Api', fqcn: '' }],
  )
  // Inside a decompiled class there is no workspace source file; the jar
  // entry itself names the current class.
  assert.deepEqual(
    jarInternals.classCandidates('refresh', {
      jarEntry: 'demo/Api.class',
      lineText: '    refresh();',
    }),
    [{ simple: 'Api', fqcn: '' }],
  )
  // A receiver call on another object must not fall back to the current class.
  assert.deepEqual(
    jarInternals.classCandidates('getToken', {
      line: 1,
      lineText: '    api.getToken(repo);',
      fileText,
      jarEntry: 'demo/Api.class',
    }),
    [],
  )
})

test('finds method and class declaration lines in decompiled source', () => {
  const source = [
    'package demo;',
    'public class Demo {',
    '   // public void helper() is mentioned in a comment',
    '   public static void helper(String value) {',
    '      run();',
    '   }',
    '   void run() {',
    '      Demo.helper("x");',
    '   }',
    '}',
  ].join('\n')
  assert.equal(jarInternals.findMethodLine(source, 'helper'), 4)
  assert.equal(jarInternals.findMethodLine(source, 'run'), 7)
  assert.equal(jarInternals.findTypeLine(source, 'Demo'), 2)
  // A call site must not win over a declaration or be reported alone.
  const callOnly = ['class X {', '  void a() {', '    util.helper(1);', '  }', '}'].join('\n')
  assert.equal(jarInternals.findMethodLine(callOnly, 'helper'), 0)
})

test('falls back to a local jar when the workspace has no declaration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-jar-def-'))
  try {
    const m2 = join(root, 'm2')
    const jarDir = join(m2, 'com', 'demo', 'demo-lib', '1.0')
    await mkdir(jarDir, { recursive: true })
    const jar = join(jarDir, 'demo-lib-1.0.jar')
    await writeFile(jar, buildZip([{ name: 'com/demo/ExternalThing.class', data: 'not-a-real-class', store: true }]))
    const result = await findJarDefinitions({
      word: 'ExternalThing',
      repoPath: root,
      lineText: 'ExternalThing thing = new ExternalThing();',
      line: 1,
      localRepository: m2,
    })
    const hit = result.definitions.find(item => item.jar === jar)
    assert.ok(hit, 'expected the fake m2 jar to be found')
    assert.equal(hit.jarEntry, 'com/demo/ExternalThing.class')
    assert.equal(hit.className, 'com.demo.ExternalThing')
    assert.equal(hit.virtual, true)
    assert.equal(hit.kind, 'class')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
