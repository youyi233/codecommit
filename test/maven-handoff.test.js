import assert from 'node:assert/strict'
import test from 'node:test'
import { buildHandoffPrompt, pickFailedLog } from '../lib/maven-handoff.js'

const LOG = [
  '[INFO] Scanning for projects...',
  ...Array.from({ length: 300 }, (_, index) => `[INFO] downloading ${index} from central`),
  '[INFO] BUILD FAILURE',
  '[ERROR] D:/EP/full/dzjy-mall/mall-component/ztb-mall-tenant/src/main/java/ShukeCheckoutService.java:[646,25] 找不到符号',
  '[ERROR]   符号:   变量 virtualCardLimitValidator',
  '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.3:compile',
].join('\n')

const DIAGNOSIS = {
  kind: 'compile',
  title: 'ztb-mall-tenant-shukemall · ztb-mall-tenant-shukemall-service 编译失败',
  detail: '编译在 ShukeCheckoutService.java:646 报错。',
  module: 'ztb-mall-tenant-shukemall-service',
  symbols: ['virtualCardLimitValidator', 'createShukeEcOrder'],
  packages: [],
  artifact: null,
  issues: [{
    file: 'D:/EP/full/dzjy-mall/mall-component/ztb-mall-tenant/src/main/java/ShukeCheckoutService.java',
    path: 'src/main/java/ShukeCheckoutService.java',
    line: 646,
    column: 25,
    message: '找不到符号',
    symbol: 'virtualCardLimitValidator',
    insideRepo: true,
  }],
  fixes: [{
    id: 'clean-rebuild',
    label: '清理重编（clean install -U）',
    detail: '先删掉 target 里的旧 class，再整仓重编并刷新快照。',
    recommended: true,
  }],
}

test('drops the [INFO] noise and says how much was cut', () => {
  const picked = pickFailedLog(LOG)
  assert.match(picked, /找不到符号/)
  assert.doesNotMatch(picked, /downloading 120/)
  assert.ok(picked.split('\n').length <= 4)
})

test('the prompt carries the facts a tool-less model could not look up', () => {
  const prompt = buildHandoffPrompt({
    repoPath: 'D:/EP/full/dzjy-mall/mall-component/ztb-mall-tenant',
    repoName: 'ztb-mall-tenant-shukemall',
    diagnosis: DIAGNOSIS,
    log: LOG,
  })
  // Who and where.
  assert.match(prompt, /ztb-mall-tenant-shukemall/)
  assert.match(prompt, /D:\/EP\/full\/dzjy-mall\/mall-component\/ztb-mall-tenant/)
  assert.match(prompt, /失败模块：ztb-mall-tenant-shukemall-service/)
  // What javac said, with an absolute file:line the session can open.
  assert.match(prompt, /找不到符号 virtualCardLimitValidator、createShukeEcOrder/)
  assert.match(prompt, /ShukeCheckoutService\.java:646:25 找不到符号/)
  // What was already tried, and the command ladder to verify the fix.
  assert.match(prompt, /清理重编（clean install -U）/)
  assert.match(prompt, /mvn -pl ztb-mall-tenant-shukemall-service -am compile/)
  // The instruction that makes a session actually fix it instead of explaining.
  assert.match(prompt, /直接动手定位并修好/)
  assert.match(prompt, /git pull/)
})

test('a log without a diagnosis still produces a usable prompt', () => {
  const prompt = buildHandoffPrompt({
    repoPath: 'D:\\EP\\repo',
    diagnosis: null,
    log: '[ERROR] BUILD FAILURE',
  })
  assert.match(prompt, /D:\/EP\/repo/)
  assert.match(prompt, /repo/)
  assert.match(prompt, /BUILD FAILURE/)
  assert.doesNotMatch(prompt, /## 报错位置/)
})

test('keeps the prompt bounded when javac prints a hundred complaints', () => {
  const issues = Array.from({ length: 40 }, (_, index) => ({
    file: `D:/EP/repo/src/Foo${index}.java`,
    path: `src/Foo${index}.java`,
    line: index + 1,
    column: 1,
    message: '找不到符号',
    symbol: 'X',
    insideRepo: true,
  }))
  const prompt = buildHandoffPrompt({
    repoPath: 'D:/EP/repo',
    diagnosis: { ...DIAGNOSIS, issues, fixes: [] },
    log: LOG,
  })
  assert.equal((prompt.match(/^- D:\/EP\/repo\/src\/Foo/gm) || []).length, 8)
  assert.doesNotMatch(prompt, /Foo39\.java/)
})
