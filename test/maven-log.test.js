import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeLog } from '../lib/maven.js'

// GBK bytes for 找不到符号 — what a Chinese Windows console hands to a Maven
// error line, and what used to reach the UI as a row of replacement chars.
const GBK_SYMBOL = Buffer.from([0xd5, 0xd2, 0xb2, 0xbb, 0xb5, 0xbd, 0xb7, 0xfb, 0xba, 0xc5])

test('decodes a UTF-8 Maven log untouched', () => {
  const chunks = ['[INFO] ', 'BUILD FAILURE\n', '[ERROR] 编译失败\n'].map(part => Buffer.from(part, 'utf8'))
  assert.equal(decodeLog(chunks), '[INFO] BUILD FAILURE\n[ERROR] 编译失败\n')
})

test('falls back to GBK when the bytes are not UTF-8', () => {
  const chunks = [Buffer.from('[ERROR] ', 'utf8'), GBK_SYMBOL]
  assert.equal(decodeLog(chunks), '[ERROR] 找不到符号')
})

test('keeps ASCII logs readable and returns empty for no chunks', () => {
  assert.equal(decodeLog([Buffer.from('[ERROR] Compilation failure', 'utf8')]), '[ERROR] Compilation failure')
  assert.equal(decodeLog([]), '')
  assert.equal(decodeLog(undefined), '')
})
