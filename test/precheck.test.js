import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { precheckPaths, scanSecrets } from '../lib/precheck.js'

test('scanSecrets finds password assignments and ignores placeholders', () => {
  const hits = scanSecrets([
    '# password=commented-out',
    'server.port=8080',
    'spring.datasource.password=SuperSecret123',
    'app.token=${APP_TOKEN}',
    'signing.secret=#{vault.secret}',
    'db.pwd=',
    'mail.password=changeme',
    'jwt.secret="realLiteralValue"',
    '<password>anotherRealPassword</password>',
    'api.accessKey=AKIA123456',
  ].join('\n'))
  assert.deepEqual(hits.map(hit => hit.line), [3, 8, 9, 10])
  assert.deepEqual(hits.map(hit => hit.key), [
    'spring.datasource.password',
    'jwt.secret',
    'password',
    'api.accessKey',
  ])
})

test('precheck flags build output, junk, big files and plaintext secrets without echoing values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-precheck-'))
  try {
    await mkdir(join(root, 'target/classes'), { recursive: true })
    await mkdir(join(root, 'src/build/classes'), { recursive: true })
    await mkdir(join(root, 'config'), { recursive: true })
    await writeFile(join(root, 'target/classes/Main.class'), 'x', 'utf8')
    await writeFile(join(root, 'src/build/classes/Util.java'), 'class Util {}\n', 'utf8')
    await writeFile(join(root, 'src/Main.class'), 'x', 'utf8')
    await writeFile(join(root, '.DS_Store'), 'x', 'utf8')
    await writeFile(join(root, 'config/application.properties'), [
      'server.port=8080',
      'spring.datasource.password=SuperSecret123',
      'app.token=${APP_TOKEN}',
    ].join('\n'), 'utf8')
    await writeFile(join(root, 'config/settings.xml'), '<settings>\n<password>mavenRealPass</password>\n</settings>\n', 'utf8')
    await writeFile(join(root, 'notes.txt'), 'this file mentions password=NotScannedBecauseTxt\n', 'utf8')
    await writeFile(join(root, 'blob.bin'), Buffer.alloc(2 * 1024 * 1024 + 10, 1))

    const paths = [
      'target/classes/Main.class',
      'src/build/classes/Util.java',
      'src/Main.class',
      '.DS_Store',
      'config/application.properties',
      'config/settings.xml',
      'notes.txt',
      'blob.bin',
      'deleted/already/gone.java',
    ]
    const findings = await precheckPaths(root, paths)
    const byPath = path => findings.filter(item => item.path === path)

    assert.deepEqual(byPath('target/classes/Main.class').map(item => item.code), ['build'])
    // `build` inside a source tree is a package name, not a build directory.
    assert.equal(byPath('src/build/classes/Util.java').length, 0)
    assert.deepEqual(byPath('src/Main.class').map(item => item.code), ['artifact'])
    assert.deepEqual(byPath('.DS_Store').map(item => item.code), ['junk'])
    assert.deepEqual(byPath('blob.bin').map(item => item.code), ['large'])
    assert.equal(byPath('notes.txt').length, 0)
    assert.equal(byPath('deleted/already/gone.java').length, 0)

    const secrets = byPath('config/application.properties')
    assert.equal(secrets.length, 1)
    assert.equal(secrets[0].code, 'secret')
    assert.equal(secrets[0].severity, 'danger')
    assert.match(secrets[0].detail, /第 2 行 spring\.datasource\.password/)
    assert.doesNotMatch(secrets[0].detail, /SuperSecret123/)
    assert.equal(JSON.stringify(findings).includes('SuperSecret123'), false)
    assert.equal(JSON.stringify(findings).includes('mavenRealPass'), false)

    const xmlSecrets = byPath('config/settings.xml')
    assert.equal(xmlSecrets.length, 1)
    assert.match(xmlSecrets[0].detail, /第 2 行 password/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
