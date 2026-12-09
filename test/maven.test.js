import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildPlan, createMavenRunner } from '../lib/maven.js'
import { DEFAULT_CONFIG } from '../lib/config.js'

test('runs a Maven command and captures its log', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-maven-'))
  try {
    const runner = createMavenRunner()
    const job = runner.start({
      repo: { path: root },
      config: {
        ...DEFAULT_CONFIG,
        mavenGoals: '--version',
        localRepository: '',
        remoteRepository: '',
        mavenSettings: '',
      },
    })
    let status = runner.status(job.id)
    for (let index = 0; index < 80 && status.status === 'running'; index += 1) {
      await new Promise(resolve => setTimeout(resolve, 250))
      status = runner.status(job.id)
    }
    assert.notEqual(status.status, 'running')
    assert.equal(status.status, 'success', status.error || status.log)
    assert.match(status.log, /Apache Maven/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('does not pass a commented placeholder as the local repository', () => {
  const plan = buildPlan({
    repo: { path: 'D:\\project' },
    config: {
      ...DEFAULT_CONFIG,
      localRepository: 'C:\\path\\to\\local\\repo',
      remoteRepository: '',
      mavenSettings: '',
    },
  })
  assert.equal(plan.localRepository, '')
  assert.equal(plan.args.some(argument => argument.startsWith('-Dmaven.repo.local=')), false)
})
