import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_SCAN_BYTES = 400_000
const LARGE_BYTES = 2 * 1024 * 1024

// Directories that are build output or IDE state almost everywhere; `bin/` is
// deliberately absent because plenty of shell projects keep real scripts there
// (Java `.class` files are caught by extension instead).
const BUILD_DIR = /(?:^|\/)(target|node_modules|\.idea|\.gradle|logs?|__pycache__)(?:\/|$)/i
const ARTIFACT_EXT = /\.(class|jar|war|ear|iml|dll|so|dylib|exe|o|obj|pyc|log|tmp|swp|swo|orig|rej|bak)$/i
const JUNK_NAME = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i

const CONFIG_EXT = /\.(properties|yml|yaml|xml|conf|config|env|ini|toml|json|sh|bat|cmd)$/i
const ENV_NAME = /(?:^|\/)\.env(?:\.|$)/i
const SECRET_KEY = /pass(?:word|wd)?|pwd|secret|access[_-]?key|secret[_-]?key|private[_-]?key|api[_-]?key|token|credential/i
const KV_LINE = /^\s*(?:export\s+|set\s+|@|")?["']?([A-Za-z0-9_.-]+)["']?\s*[:=]\s*(.*?)\s*$/
const XML_LINE = /<([A-Za-z0-9_.:-]+)>([^<]+)<\/\1>/
// Values that are clearly not a literal secret: env/placeholder syntax, empty
// markers, or obvious examples. Checked against the unquoted trimmed value.
const PLACEHOLDER = /^(?:\$\{[^}]*\}|#\{[^}]*\}|%\([^)]*\)|@[^@\s]+@|<[^>]*>|\{\{[^}]*\}\}|\$[A-Za-z_]\w*|\$\([^)]*\)|\*+|x{3,}|\.{3,}|-+|true|false|null|none|change[_-]?me|your[_-][\w-]*|example|enc\([^)]*\)|cipher.*)$/i

const SEVERITY = { secret: 'danger' }

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function looksLikeSecret(value) {
  const trimmed = String(value ?? '').trim().replace(/^["']|["']$/g, '').trim()
  if (!trimmed) return false
  if (trimmed.includes('${') || trimmed.includes('#{')) return false
  if (PLACEHOLDER.test(trimmed)) return false
  return true
}

/**
 * Character-level report for one text file: which lines assign a value to a
 * password/secret/token style key. Only the key and line number leave here -
 * the value itself is never echoed back into the UI or the logs.
 */
function scanSecrets(text) {
  const hits = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length && index < 20_000; index += 1) {
    const raw = lines[index]
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith('<!--')) continue
    const xml = XML_LINE.exec(line)
    if (xml) {
      if (SECRET_KEY.test(xml[1]) && looksLikeSecret(xml[2])) hits.push({ line: index + 1, key: xml[1] })
      continue
    }
    const kv = KV_LINE.exec(line)
    if (!kv) continue
    const [, key, value] = kv
    if (!SECRET_KEY.test(key)) continue
    if (!looksLikeSecret(value)) continue
    hits.push({ line: index + 1, key })
  }
  return hits
}

async function readSnippet(absolute, size) {
  const handle = await open(absolute, 'r')
  try {
    const length = Math.min(size, MAX_SCAN_BYTES)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, 0)
    if (buffer.includes(0)) return null
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * Look at the files about to be committed and describe anything suspicious:
 * build output, IDE/OS litter, big blobs and plaintext credentials in config
 * files. Warnings only - the panel shows them and lets the user decide.
 */
export async function precheckPaths(root, relPaths) {
  const findings = []
  for (const rel of relPaths) {
    const absolute = join(root, rel)
    const info = await lstat(absolute).catch(() => null)
    if (!info || !info.isFile()) continue

    const build = BUILD_DIR.exec(rel)
    if (build) {
      findings.push({
        path: rel,
        code: 'build',
        severity: 'warn',
        title: '构建产物/依赖目录',
        detail: `位于 ${build[1]}/ 下，通常是编译或下载出来的，不该进版本库。`,
      })
      continue
    }
    const name = rel.split('/').pop() || rel
    if (JUNK_NAME.test(name) || name.startsWith('~$') || name.endsWith('~')) {
      findings.push({
        path: rel,
        code: 'junk',
        severity: 'warn',
        title: '系统/编辑器临时文件',
        detail: '这类文件是系统或编辑器生成的，不该提交。',
      })
      continue
    }
    const ext = ARTIFACT_EXT.exec(name)
    if (ext) {
      findings.push({
        path: rel,
        code: 'artifact',
        severity: 'warn',
        title: '编译产物/临时文件',
        detail: `.${ext[1]} 通常是编译产物或临时文件；依赖包如果必须随仓库走，可以忽略这条继续提交。`,
      })
      if (info.size >= LARGE_BYTES) {
        findings.push({
          path: rel,
          code: 'large',
          severity: 'warn',
          title: '大文件',
          detail: `文件有 ${mb(info.size)}（超过 2 MB），提交后每次克隆都会变慢。`,
        })
      }
      continue
    }
    if (info.size >= LARGE_BYTES) {
      findings.push({
        path: rel,
        code: 'large',
        severity: 'warn',
        title: '大文件',
        detail: `文件有 ${mb(info.size)}（超过 2 MB），提交后每次克隆都会变慢。`,
      })
    }
    if (!CONFIG_EXT.test(name) && !ENV_NAME.test(rel)) continue
    const snippet = await readSnippet(absolute, info.size).catch(() => null)
    if (!snippet) continue
    const secrets = scanSecrets(snippet)
    if (secrets.length === 0) continue
    const shown = secrets.slice(0, 3).map(hit => `第 ${hit.line} 行 ${hit.key}`).join('、')
    findings.push({
      path: rel,
      code: 'secret',
      severity: 'danger',
      title: '疑似明文密码/密钥',
      detail: `${shown}${secrets.length > 3 ? ` 等 ${secrets.length} 处` : ''}（只提示位置，不回显内容）`,
    })
  }
  return findings
}

export { SEVERITY, scanSecrets }
