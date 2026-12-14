import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { analyzeRepos, buildBatchPlan, parsePom } from '../lib/maven-graph.js'

const PARENT = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.epoint</groupId>
  <artifactId>nc-mall-parent</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
</project>`

const DEP = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.epoint</groupId>
  <artifactId>sh-mall</artifactId>
  <version>1.0.0</version>
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <scope>provided</scope>
    </dependency>
  </dependencies>
</project>`

const CHILD = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.epoint</groupId>
    <artifactId>nc-mall-parent</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>nc-mall-commerce</artifactId>
  <dependencies>
    <!-- <dependency><artifactId>commented-out</artifactId></dependency> -->
    <dependency>
      <groupId>com.epoint</groupId>
      <artifactId>sh-mall</artifactId>
      <version>1.0.0</version>
    </dependency>
    <dependency>
      <groupId>junit</groupId>
      <artifactId>junit</artifactId>
      <version>4.13.2</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>`

test('parses coordinates, parent and dependencies; version falls back to the parent', () => {
  const pom = parsePom(CHILD)
  assert.equal(pom.artifactId, 'nc-mall-commerce')
  // The child declares no <version>: Maven inherits the parent's, and so must we.
  assert.equal(pom.version, '1.0.0')
  assert.equal(pom.groupId, 'com.epoint')
  assert.equal(pom.parent.artifactId, 'nc-mall-parent')
  assert.deepEqual(pom.dependencies.map(dep => dep.artifactId), ['sh-mall', 'junit'])
  assert.equal(parsePom('<not-a-pom/>'), null)
})

test('puts the parent and the dependency before the repo that needs them', () => {
  const plan = analyzeRepos([
    { path: '/c', name: 'nc-mall-commerce', pom: parsePom(CHILD) },
    { path: '/p', name: 'nc-mall-parent', pom: parsePom(PARENT) },
    { path: '/s', name: 'sh-mall', pom: parsePom(DEP) },
  ])
  assert.deepEqual(plan.order, ['/p', '/s', '/c'])
  const child = plan.steps.find(step => step.path === '/c')
  assert.equal(child.order, 3)
  assert.equal(child.depth, 1)
  assert.deepEqual(child.relations.map(item => item.kind).sort(), ['dependency', 'parent'])
  assert.equal(plan.related, 1)
  assert.deepEqual(plan.warnings, [])
})

test('keeps the picked order for unrelated repos and reports a cycle instead of hanging', () => {
  const plain = analyzeRepos([
    { path: '/a', name: 'a', pom: parsePom(DEP) },
    { path: '/b', name: 'b', pom: null },
  ])
  assert.deepEqual(plain.order, ['/a', '/b'])
  assert.equal(plain.steps[1].warnings.length, 1)
  assert.equal(plain.related, 0)

  const loop = (artifactId, other) => parsePom(`<project>
    <groupId>com.epoint</groupId>
    <artifactId>${artifactId}</artifactId>
    <version>1.0.0</version>
    <dependencies><dependency><groupId>com.epoint</groupId>
    <artifactId>${other}</artifactId></dependency></dependencies>
  </project>`)
  const cyclic = analyzeRepos([
    { path: '/x', name: 'x', pom: loop('x', 'y') },
    { path: '/y', name: 'y', pom: loop('y', 'x') },
  ])
  assert.deepEqual(cyclic.order, ['/x', '/y'])
  assert.match(cyclic.warnings[0], /互相依赖/)
})

test('reads pom.xml from disk and tolerates a repo without one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-maven-graph-'))
  try {
    await mkdir(join(root, 'child'), { recursive: true })
    await mkdir(join(root, 'parent'), { recursive: true })
    await mkdir(join(root, 'plain'), { recursive: true })
    await writeFile(join(root, 'child', 'pom.xml'), CHILD, 'utf8')
    await writeFile(join(root, 'parent', 'pom.xml'), PARENT, 'utf8')
    const plan = await buildBatchPlan([
      { path: join(root, 'child'), name: 'nc-mall-commerce' },
      { path: join(root, 'plain'), name: 'plain' },
      { path: join(root, 'parent'), name: 'nc-mall-parent' },
    ])
    // `plain` has no relationship so it keeps the picked order and comes first;
    // what matters is that the parent still lands before its child.
    assert.deepEqual(plan.order, [
      join(root, 'plain'),
      join(root, 'parent'),
      join(root, 'child'),
    ])
    assert.equal(plan.steps[2].parent, 'nc-mall-parent')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
