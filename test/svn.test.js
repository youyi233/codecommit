import test from 'node:test'
import assert from 'node:assert/strict'
import { parseInfoXml, parseStatusXml } from '../lib/svn.js'

test('parses SVN status XML into normalized file rows', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<status>
<target path=".">
<entry path="src/app.js">
<wc-status item="modified" props="none" revision="12">
<commit revision="11"><author>alice</author></commit>
</wc-status>
</entry>
<entry path="src/new file.js">
<wc-status item="unversioned" props="none" revision="0" />
</entry>
<entry path="src/conflict.js">
<wc-status item="conflicted" props="none" revision="12" />
</entry>
<entry path="src/removed.js">
<wc-status item="missing" props="none" revision="12" />
</entry>
</target>
</status>`
  const files = parseStatusXml(xml)
  assert.equal(files.length, 4)
  assert.deepEqual(files.map(file => file.path).sort(), [
    'src/app.js',
    'src/conflict.js',
    'src/new file.js',
    'src/removed.js',
  ])
  assert.equal(files.find(file => file.path === 'src/app.js').status, 'M')
  assert.equal(files.find(file => file.path === 'src/new file.js').untracked, true)
  assert.equal(files.find(file => file.path === 'src/conflict.js').conflicted, true)
  assert.equal(files.find(file => file.path === 'src/removed.js').status, '!')
})

test('parses SVN info XML for branch and repository context', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry kind="dir" path="." revision="42">
<url>https://svn.example.com/repo/trunk</url>
<relative-url>^/trunk</relative-url>
<repository><root>https://svn.example.com/repo</root></repository>
</entry>
</info>`
  const info = parseInfoXml(xml)
  assert.equal(info.url, 'https://svn.example.com/repo/trunk')
  assert.equal(info.relativeUrl, '^/trunk')
  assert.equal(info.repositoryRoot, 'https://svn.example.com/repo')
  assert.equal(info.revision, '42')
})
