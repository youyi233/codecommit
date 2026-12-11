import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnoseMavenLog } from '../lib/maven-diagnose.js'

// Trimmed from a real run: four modules, the action module fails to compile.
const COMPILE_LOG = [
  '[INFO] Scanning for projects...',
  '[INFO] ztb-mall-tenant-cqyongchuanmall ............. SUCCESS [  0.712 s]',
  '[INFO] ztb-mall-tenant-cqyongchuanmall-api ......... SUCCESS [  1.824 s]',
  '[INFO] ztb-mall-tenant-cqyongchuanmall-action ...... FAILURE [  2.321 s]',
  '[INFO] BUILD FAILURE',
  '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.3:compile (default-compile) on project ztb-mall-tenant-cqyongchuanmall-action: Compilation failure',
  '[ERROR] /D:/Epoint/gitProject/fuliMallProject/dzjy-mall/mall-component/ztb-mall-tenant/ztb-mall-tenant-cqyongchuanmall/ztb-mall-tenant-cqyongchuanmall-action/src/main/java/com/epoint/mall/rest/spordersubmit/service/CqYcOrderSubmitService.java:[38,29] 找不到符号',
  '[ERROR]   符号:   类 CqYcOrderInfoDto',
  '[ERROR]   位置: 类 com.epoint.mall.rest.spordersubmit.service.CqYcOrderSubmitService',
].join('\n')

const DEPENDENCY_LOG = [
  '[INFO] BUILD FAILURE',
  '[ERROR] Failed to execute goal on project ztb-mall-action: Could not resolve dependencies for project com.epoint:ztb-mall-action:jar:1.0.0: ',
  'Could not find artifact com.epoint:sh-mall-api:jar:1.0.1-SNAPSHOT in dsh-codecommit (http://repo.example.invalid/repository/maven-public/)',
  '[ERROR] was cached in the local repository, resolution will not be reattempted until the update interval of dsh-codecommit has elapsed or updates are forced',
].join('\n')

test('names the compile error that stopped the reactor', () => {
  const result = diagnoseMavenLog(COMPILE_LOG, { name: 'ztb-mall-tenant-cqyongchuanmall' })
  assert.equal(result.kind, 'compile')
  assert.equal(result.module, 'ztb-mall-tenant-cqyongchuanmall-action')
  assert.deepEqual(result.symbols, ['CqYcOrderInfoDto'])
  assert.match(result.title, /编译失败/)
  assert.match(result.title, /CqYcOrderInfoDto/)
  // Fastest answer first: compile the one module, skip packaging entirely.
  assert.equal(result.fixes[0].id, 'compile-module')
  assert.equal(result.fixes[0].goals, 'compile')
  assert.equal(result.fixes[0].module, 'ztb-mall-tenant-cqyongchuanmall-action')
  // Then the full rebuild, which is what actually produces the jar.
  const clean = result.fixes.find(fix => fix.id === 'clean-rebuild')
  assert.equal(clean.goals, 'clean install')
  assert.match(clean.args, /-U/)
  assert.equal(result.fixes.filter(fix => fix.recommended).length, 1)
})

test('reports the file and line javac complained about', () => {
  const result = diagnoseMavenLog(COMPILE_LOG, { name: 'ztb-mall' })
  assert.equal(result.issues.length, 1)
  const [issue] = result.issues
  // Windows separators are normalised so the UI can open the path in the repo.
  assert.equal(issue.file, '/D:/Epoint/gitProject/fuliMallProject/dzjy-mall/mall-component/ztb-mall-tenant/'
    + 'ztb-mall-tenant-cqyongchuanmall/ztb-mall-tenant-cqyongchuanmall-action/src/main/java/com/epoint/mall/'
    + 'rest/spordersubmit/service/CqYcOrderSubmitService.java')
  assert.equal(issue.line, 38)
  assert.equal(issue.column, 29)
  assert.equal(issue.symbol, 'CqYcOrderInfoDto')
  assert.match(issue.location, /CqYcOrderSubmitService/)
  assert.match(issue.message, /找不到符号/)
})

test('reads a missing variable the same way as a missing class', () => {
  // Straight from a real log: the field was never injected, not a missing jar.
  const log = [
    '[INFO] BUILD FAILURE',
    '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.3:compile '
      + '(default-compile) on project ztb-mall-tenant-shukemall-service: Compilation failure',
    '[ERROR] /D:/Epoint/gitProject/fuliMallProject/dzjy-mall/mall-component/ztb-mall-tenant/'
      + 'ztb-mall-tenant-shukemall/ztb-mall-tenant-shukemall-service/src/main/java/com/epoint/mall/rest/'
      + 'index/checkout/ShukelLocalFulfillment.java:[26,35] 找不到符号',
    '[ERROR]   符号:   变量 iframeConfigService',
    '[ERROR]   位置: 类 com.epoint.mall.rest.index.checkout.ShukelLocalFulfillment',
  ].join('\n')
  const result = diagnoseMavenLog(log, { name: 'sh-mall' })
  assert.deepEqual(result.symbols, ['iframeConfigService'])
  assert.equal(result.issues[0].line, 26)
  assert.equal(result.issues[0].symbol, 'iframeConfigService')
  assert.match(result.detail, /ShukelLocalFulfillment\.java:26/)
})

test('picks up an artifact that Maven refuses to download a second time', () => {
  const result = diagnoseMavenLog(DEPENDENCY_LOG, { name: 'ztb-mall' })
  assert.equal(result.kind, 'dependency')
  assert.equal(result.staleCache, true)
  assert.deepEqual(result.artifact, {
    group: 'com.epoint',
    artifact: 'sh-mall-api',
    version: '1.0.1-SNAPSHOT',
  })
  assert.match(result.title, /com\.epoint:sh-mall-api/)
  // The whole point: delete the cached copy instead of asking the user to poke
  // around in ~/.m2 by hand.
  assert.equal(result.fixes[0].id, 'purge-local')
  assert.deepEqual(result.fixes[0].purge, result.artifact)
  assert.ok(result.fixes.some(fix => fix.id === 'update-snapshots'))
})

test('a mojibake log still yields the right kind and a usable fix', () => {
  // Older runs decoded GBK as UTF-8, so every Chinese word became U+FFFD. The
  // diagnosis must not depend on those words.
  const garbled = COMPILE_LOG.replace(/找不到符号/g, '\uFFFD\uFFFD\uFFFD')
  const result = diagnoseMavenLog(garbled, { name: 'ztb-mall' })
  assert.equal(result.kind, 'compile')
  // The module comes from the FAILURE line, which is language neutral; the
  // single-module compile is still offered even with unreadable Chinese.
  assert.equal(result.fixes[0].id, 'compile-module')
  assert.ok(result.fixes.some(fix => fix.id === 'clean-rebuild'))
})

test('an unrecognised failure still offers the generic retries', () => {
  const result = diagnoseMavenLog('[INFO] BUILD FAILURE\n[ERROR] something odd happened', {})
  assert.equal(result.kind, 'unknown')
  assert.match(result.title, /构建失败/)
  const ids = result.fixes.map(fix => fix.id)
  assert.deepEqual(ids, ['update-snapshots', 'clean-rebuild'])
})

test('every fix carries arguments the server can execute', () => {
  for (const log of [COMPILE_LOG, DEPENDENCY_LOG, '[ERROR] BUILD FAILURE']) {
    for (const fix of diagnoseMavenLog(log).fixes) {
      assert.ok(['update-snapshots', 'clean-rebuild', 'purge-local', 'compile-module'].includes(fix.id))
      assert.ok(fix.goals || fix.args, `${fix.id} 必须带上要执行的参数`)
      assert.equal(typeof fix.label, 'string')
      assert.equal(typeof fix.detail, 'string')
    }
  }
})
