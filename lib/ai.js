import { ScmError } from './util.js'
import { applyConflictChoices } from './conflict.js'

const MAX_AI_INPUT = 120_000
const MAX_TOKENS = 16_000
/** Above this the full sides are dropped: the marker file already holds both. */
const SIDE_DUMP_LIMIT = 30_000

function selectMarked(text, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(text)
  return match ? match[1] : null
}

export function extractResolution(raw) {
  const response = String(raw ?? '')
  let content = selectMarked(response, 'resolved_file')
  if (content === null) {
    const fenced = /```[a-zA-Z0-9_+-]*\n([\s\S]*?)```/.exec(response)
    content = fenced ? fenced[1] : response
  }
  content = content.replace(/^\s*\n/, '').replace(/\s+$/, '')
  const summary = (selectMarked(response, 'summary') || '').trim()
  return { content, summary }
}

/**
 * Per-conflict-block answers, keyed by the 1-based number used in the prompt.
 *
 * Rewriting a whole file is the wrong shape for this job: a 900-line file needs
 * tens of thousands of output tokens (more than the model will give, hence
 * "结果不完整"), and every line it retypes is a chance to drop an unrelated edit.
 * Asking only for the merged hunks keeps the answer small and lets the plugin
 * splice it in through the same code path the manual 自定义 choice uses.
 */
export function extractBlockResolutions(raw) {
  const text = String(raw ?? '')
  const resolutions = new Map()
  const open = /<resolution\b([^>]*)>/gi
  const starts = []
  let match
  while ((match = open.exec(text))) {
    starts.push({ attr: match[1], start: match.index, bodyStart: open.lastIndex })
  }
  let next = 1
  for (let i = 0; i < starts.length; i += 1) {
    const { attr, bodyStart } = starts[i]
    // Stop at the next block, an explicit closing tag, or the summary. Models
    // sometimes drop a closing tag, and a strict </resolution> match then
    // swallowed every later block into the first one.
    const limit = i + 1 < starts.length ? starts[i + 1].start : text.length
    let bodyEnd = limit
    const closing = /<\/resolution>|<summary>/i.exec(text.slice(bodyStart, limit))
    if (closing) bodyEnd = bodyStart + closing.index
    const index = /\bindex\s*=\s*["']?(\d+)/i.exec(attr)?.[1]
    // Some models drop the attribute; fall back to document order.
    const number = Number(index) || next
    const body = text.slice(bodyStart, bodyEnd)
      .replace(/<\/resolution>\s*$/i, '')
      .replace(/^[ \t]*\r?\n/, '')
      .replace(/\s+$/, '')
    if (number >= 1) resolutions.set(number, body)
    next = Math.max(next, number + 1)
  }
  return resolutions
}
function numberedSection(name, content, limit) {
  if (content === null || content === undefined) return ''
  const text = String(content)
  const clipped = text.length > limit ? `${text.slice(0, limit)}\n…（已截断）` : text
  return `\n\n=== ${name} ===\n${clipped}`
}

export function buildConflictPrompt({ path, kind, content, blocks, base, ours, theirs, only = null }) {
  const wanted = only
    ? blocks.filter(block => only.includes(block.index + 1))
    : blocks
  const markers = wanted.map(block => [
    `冲突块 #${block.index + 1}（文件第 ${block.startLine}-${block.endLine} 行，回答时写 index="${block.index + 1}"）`,
    `当前分支 ${block.ours.length} 行：`,
    block.ours.join('\n'),
    block.base
      ? `共同祖先 ${block.base.length} 行：\n${block.base.join('\n')}`
      : '',
    `传入分支 ${block.theirs.length} 行：`,
    block.theirs.join('\n'),
  ].filter(Boolean).join('\n')).join('\n\n')

  // Full side dumps are only worth the tokens for small files; the marker file
  // above already contains both sides for the big ones.
  const sides = String(content).length <= SIDE_DUMP_LIMIT
    ? [
      numberedSection('BASE 版本（共同祖先）', base, 10_000),
      numberedSection('当前分支完整版本', ours, 12_000),
      numberedSection('传入分支完整版本', theirs, 12_000),
    ].join('')
    : ''

  const example = wanted.map(block => [
    `<resolution index="${block.index + 1}">`,
    `第 ${block.index + 1} 处冲突合并后的完整内容`,
    '</resolution>',
  ].join('\n')).join('\n')

  const request = [
    only
      ? `上一次回答只覆盖了部分冲突块。请只补上这个文件中第 ${only.join('、')} 处冲突块的合并结果。`
      : `请解决 ${kind === 'svn' ? 'SVN' : 'Git'} 工作副本中的一个合并冲突。`,
    `文件：${path}`,
    '',
    '要求：',
    '- 只输出每个冲突块的合并结果，不要重写整个文件，不要输出未冲突的行。',
    '- 每块的输出必须能直接替换文件中从 `<<<<<<<` 行到 `>>>>>>>` 行的全部内容（包含这三行标记），不要保留任何冲突标记。',
    '- 保留双方真正需要的修改，消除重复逻辑；缩进、换行、命名风格与原文一致。',
    '- 按下面的编号逐块输出，不要合并或跳过任何一块。',
    '',
    `工作区中带冲突标记的文件（共 ${blocks.length} 处冲突）：`,
    '```',
    content,
    '```',
    '',
    '冲突块：',
    markers,
    sides,
    '',
    '只返回以下格式，不要解释、不要 Markdown 代码围栏：',
    example,
    '<summary>一句中文说明你如何合并</summary>',
  ].join('\n')

  return request
}

/**
 * Ask the currently selected DSH model for one merged hunk per conflict block,
 * then splice those hunks in locally. Returns a complete file for the caller to
 * show; nothing is written until the user confirms.
 */
export async function resolveWithAi({ getLlm, getModel, path, kind, content, blocks, base, ours, theirs, sessionId, signal }) {
  const llm = getLlm?.()
  if (!llm?.stream) {
    throw new ScmError('当前 DSH 没有可用的模型服务，无法使用 AI 解决冲突。', 'AI_UNAVAILABLE', 503)
  }
  const selection = getModel?.()
  if (!selection?.provider || !selection?.model) {
    throw new ScmError('没有读取到当前选择的模型，请先在 DSH 中选择模型。', 'AI_NO_MODEL', 503)
  }
  if (String(content).length > MAX_AI_INPUT) {
    throw new ScmError(
      `文件超过 ${Math.round(MAX_AI_INPUT / 1000)}K 字符，为避免截断没有发送给 AI。请手动解决，或先缩小文件。`,
      'AI_FILE_TOO_LARGE',
      413,
    )
  }

  const system = '你是一名严谨的合并冲突解决专家。你只按请求的 XML 结构输出每个冲突块的合并结果，不输出额外解释。'

  async function ask(prompt) {
    const messages = [{
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    }]
    let raw = ''
    let finish = null
    try {
      for await (const chunk of llm.stream({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        ...(sessionId ? { sessionId } : {}),
        system,
        messages,
        temperature: 0.1,
        maxTokens: MAX_TOKENS,
        signal,
      })) {
        if (chunk?.type === 'text-delta') raw += chunk.text || ''
        if (chunk?.type === 'finish') finish = chunk.reason
      }
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw new ScmError(`AI 请求失败：${error.message}`, 'AI_REQUEST_FAILED', 502, error.stack || '')
    }

    if (finish?.kind === 'error') {
      throw new ScmError(
        `AI 请求失败：${finish.failure?.message || finish.failure?.code || '未知错误'}`,
        'AI_REQUEST_FAILED',
        502,
      )
    }
    if (finish?.kind === 'aborted') {
      throw new ScmError('AI 请求已取消。', 'AI_ABORTED', 499)
    }
    return { raw, finish }
  }

  const first = await ask(buildConflictPrompt({ path, kind, content, blocks, base, ours, theirs }))
  let raw = first.raw
  if (!raw.trim()) {
    throw new ScmError('AI 没有返回内容。', 'AI_EMPTY', 502)
  }

  let truncated = first.finish?.kind === 'max-tokens'
  const hunks = extractBlockResolutions(raw)
  const missingNumbers = () => blocks
    .map(block => block.index + 1)
    .filter(number => !(hunks.get(number) || '').trim())
  const missingAtFirst = missingNumbers()

  // Partial answers happen (the model skips a block, drops a closing tag, or
  // runs out of output). Ask one small follow-up for only the missing blocks
  // instead of throwing the whole merge away.
  if (missingAtFirst.length > 0 && missingAtFirst.length < blocks.length) {
    try {
      const retry = await ask(buildConflictPrompt({
        path, kind, content, blocks, base, ours, theirs, only: missingAtFirst,
      }))
      if (retry.finish?.kind === 'max-tokens') truncated = true
      if (retry.raw?.trim()) {
        raw += `\n${retry.raw}`
        for (const [number, text] of extractBlockResolutions(retry.raw)) {
          if (!(hunks.get(number) || '').trim() && text.trim()) hunks.set(number, text)
        }
      }
    } catch (error) {
      if (error?.name === 'AbortError' || error?.code === 'AI_ABORTED') throw error
      // Keep the first answer; the error below reports what is still missing.
    }
  }

  const missing = missingNumbers()
  const nonEmpty = [...hunks.values()].filter(text => text.trim().length > 0)
  const summary = (selectMarked(raw, 'summary') || '').trim()

  if (hunks.size > 0 && nonEmpty.length === 0) {
    throw new ScmError(
      'AI 返回的每个冲突块都是空的，没有写回文件。请重试，或手动逐块选择。',
      'AI_EMPTY',
      502,
    )
  }

  // Preferred path: splice the per-block answers in. Unconflicted lines then stay
  // byte-identical, and the answer is small enough to arrive in one piece even
  // for a long file. A truncated stream that still covered every block is fine.
  if (hunks.size > 0 && missing.length === 0) {
    const choices = blocks.map(block => ({
      index: block.index,
      choice: 'custom',
      text: hunks.get(block.index + 1),
    }))
    let applied
    try {
      applied = applyConflictChoices(content, choices, { requireAll: true })
    } catch (error) {
      throw new ScmError(
        `AI 合并结果无法写回文件：${error.message}请重试，或手动逐块选择。`,
        'AI_TRUNCATED',
        502,
        String(error?.message || ''),
      )
    }
    if (applied.remainingMarkers) {
      throw new ScmError(
        'AI 合并结果里仍残留冲突标记，已拒绝应用。请重试，或手动处理。',
        'AI_MARKERS',
        502,
      )
    }
    return {
      content: applied.content,
      summary: summary || `AI 已合并 ${blocks.length} 处冲突，请检查后再应用。`,
      provider: selection.provider,
      model: selection.model,
      blocks: blocks.length,
      rawLength: raw.length,
    }
  }

  if (hunks.size > 0) {
    throw new ScmError(
      `AI 只解决了 ${Math.min(nonEmpty.length, blocks.length)} / ${blocks.length} 处冲突${truncated ? '（输出被截断）' : ''}${missing.length ? `，缺少第 ${missing.join('、')} 处` : ''}，没有写回文件。请重试，或手动处理剩下的冲突。`,
      'AI_TRUNCATED',
      502,
      `missing blocks: ${missing.join(', ')}`,
    )
  }

  // Fallback: a model that ignores the hunk format and rewrites the file anyway.
  const explicitWhole = /<resolved_file>/i.test(raw) || /```[a-zA-Z0-9_+-]*\n[\s\S]*?```/.test(raw)
  if (explicitWhole) {
    const { content: resolved } = extractResolution(raw)
    if (!resolved.trim()) {
      throw new ScmError('AI 返回的解决结果为空。', 'AI_EMPTY', 502)
    }
    if (/^(?:<<<<<<<|=======|>>>>>>>)/m.test(resolved)) {
      throw new ScmError('AI 结果里仍然包含冲突标记，已拒绝应用。请手动解决。', 'AI_MARKERS', 502)
    }
    return {
      content: resolved,
      summary: summary || 'AI 已生成完整解决结果，请检查后再应用。',
      provider: selection.provider,
      model: selection.model,
      blocks: blocks.length,
      rawLength: raw.length,
    }
  }

  throw new ScmError(
    truncated
      ? `AI 输出被截断（${blocks.length} 处冲突没有得到完整结果），没有写回文件。请重试，或改用逐块选择。`
      : 'AI 没有按约定返回每个冲突块的解决结果，请重试，或手动逐块选择。',
    'AI_TRUNCATED',
    502,
  )
}


function extractTag(text, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(text)
  return match ? match[1].trim() : ''
}

/**
 * Normalize the model's `<message>` / `<risks>` answer. Models sometimes wrap
 * the message in quotes or forget the tags, so fall back to the first
 * non-empty line rather than failing the whole request.
 */
export function extractCommitSuggestion(raw) {
  const text = String(raw ?? '').trim()
  let message = extractTag(text, 'message')
  if (!message && !/<[a-z][a-z-]*>/i.test(text)) {
    // Untagged prose: first non-empty line. If the model did answer with tags
    // but skipped <message>, there is nothing trustworthy to use.
    const line = text.split('\n').map(item => item.trim()).find(Boolean) || ''
    message = line.replace(/^(?:[-*•]|\d+[.)、])\s*/, '')
  }
  message = message
    .split('\n')
    .map(item => item.trim())
    .filter(Boolean)[0] || ''
  message = message
    .replace(/^(?:[-*•]|\d+[.)、])\s*/, '')
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
  const risks = extractTag(text, 'risks')
    .split('\n')
    .map(line => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim())
    .filter(line => line && !/^(?:无|none|n\/a|没有(?:风险|明显风险)?|nothing)[。.]?$/i.test(line))
    .slice(0, 4)
  return { message: message.slice(0, 120), risks }
}

export function buildCommitPrompt({ diff, paths = [], history = [], untracked = [], truncated = false }) {
  const fileList = paths.slice(0, 40).map(path => `- ${path}`).join('\n')
  const moreFiles = paths.length > 40 ? `\n- …另有 ${paths.length - 40} 个文件` : ''
  const examples = history.slice(0, 10).map(item => `- ${item}`).join('\n')
  const newFiles = untracked.length > 0
    ? `\n\n未被 Git 跟踪的新文件（预览）：\n${untracked.map(file => `--- ${file.path} ---\n${file.preview}`).join('\n')}`
    : ''
  const parts = [
    '请为下面这次改动写一条中文提交说明，并做一次提交前风险审查。',
    '',
    '要求：',
    '- <message> 只写一行中文，动词开头，说清楚改了什么或为什么，不超过 60 字，不要句号结尾，不要 emoji 或前缀。',
    '- <risks> 最多 4 条，只写真正值得注意的风险或遗漏（如误提交构建产物/密钥/大文件、缺少脚本、可能破坏兼容性）；没有实质风险就留空，不要凑数。',
    '- 只返回以下格式，不要解释、不要 Markdown 代码围栏：',
    '<message>修复登录页在窄屏下的布局溢出</message>',
    '<risks>',
    '- 风险说明（没有就留空）',
    '</risks>',
  ]
  if (examples) parts.push('', `仓库最近的提交说明（模仿风格，不要照抄）：`, examples)
  parts.push('', `本次涉及 ${paths.length} 个文件：`, fileList + moreFiles)
  if (newFiles) parts.push(newFiles)
  parts.push(
    '',
    `改动差异${truncated ? '（已截断，只展示前一部分）' : ''}：`,
    '```diff',
    diff || '（没有可读的文本差异）',
    '```',
  )
  return parts.join('\n')
}

export async function suggestCommit({ getLlm, getModel, diff, paths, history, untracked, truncated = false, sessionId, signal }) {
  const llm = getLlm?.()
  if (!llm?.stream) {
    throw new ScmError('当前 DSH 没有可用的模型服务，无法生成提交说明。', 'AI_UNAVAILABLE', 503)
  }
  const selection = getModel?.()
  if (!selection?.provider || !selection?.model) {
    throw new ScmError('没有读取到当前选择的模型，请先在 DSH 中选择模型。', 'AI_NO_MODEL', 503)
  }
  const prompt = buildCommitPrompt({ diff, paths, history, untracked, truncated })
  let raw = ''
  let finish = null
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(sessionId ? { sessionId } : {}),
      system: '你是一名严谨的软件工程师，负责写提交说明和做提交前风险审查。你严格按请求的 XML 标签输出，不输出额外解释。',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.2,
      maxTokens: 2_000,
      signal,
    })) {
      if (chunk?.type === 'text-delta') raw += chunk.text || ''
      if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ScmError(`AI 请求失败：${error.message}`, 'AI_REQUEST_FAILED', 502, error.stack || '')
  }
  if (finish?.kind === 'error') {
    throw new ScmError(`AI 请求失败：${finish.failure?.message || finish.failure?.code || '未知错误'}`, 'AI_REQUEST_FAILED', 502)
  }
  if (finish?.kind === 'aborted') throw new ScmError('AI 请求已取消。', 'AI_ABORTED', 499)
  if (!raw.trim()) throw new ScmError('AI 没有返回内容。', 'AI_EMPTY', 502)
  const parsed = extractCommitSuggestion(raw)
  if (!parsed.message) {
    throw new ScmError('AI 返回的内容里没有可用的提交说明，请重试。', 'AI_EMPTY', 502, raw)
  }
  return {
    message: parsed.message,
    risks: parsed.risks,
    provider: selection.provider,
    model: selection.model,
    rawLength: raw.length,
  }
}

export function buildBatchCommitPrompt({ repos = [], truncated = false }) {
  const fileCount = repos.reduce((sum, repo) => sum + (repo.paths?.length || 0), 0)
  const sections = repos.map(repo => {
    const paths = repo.paths || []
    const files = paths.slice(0, 30).map(path => `- ${path}`).join('\n')
    const more = paths.length > 30 ? `\n- …另有 ${paths.length - 30} 个文件` : ''
    const examples = (repo.history || []).slice(0, 4).map(item => `  - ${item}`).join('\n')
    const diff = repo.diff
      ? `\n\`\`\`diff\n${repo.diff}\n\`\`\``
      : '\n（没有可读的文本差异）'
    return [
      `【仓库 ${repo.name}】（${paths.length} 个文件${repo.truncated ? '，差异已截断' : ''}）`,
      files + more,
      examples ? `该仓库最近提交（参考风格，不要照抄）：\n${examples}` : '',
      diff,
    ].filter(Boolean).join('\n')
  }).join('\n\n')

  return [
    '请为下面这批跨仓库改动写一条中文提交说明（这些仓库将使用同一条提交说明一起提交）。',
    '',
    '要求：',
    '- <message> 只写一行中文，动词开头，概括这批改动共同的主题；改动跨多个不相关的模块时用「X、Y、Z」并列概括，不超过 60 字，不要句号结尾，不要 emoji 或前缀。',
    '- 只返回以下格式，不要解释、不要 Markdown 代码围栏：',
    '<message>修复多个模块的订单金额计算与展示问题</message>',
    '',
    `共涉及 ${repos.length} 个仓库、${fileCount} 个文件。`,
    '',
    sections,
    '',
    `改动差异${truncated ? '（已截断，只展示前一部分）' : ''}：`,
    '（已按仓库列在上面，未列出的文件请依据文件路径与最近提交推断）',
  ].join('\n')
}

export async function suggestBatchCommit({ getLlm, getModel, repos = [], truncated = false, sessionId, signal }) {
  const llm = getLlm?.()
  if (!llm?.stream) {
    throw new ScmError('当前 DSH 没有可用的模型服务，无法生成提交说明。', 'AI_UNAVAILABLE', 503)
  }
  const selection = getModel?.()
  if (!selection?.provider || !selection?.model) {
    throw new ScmError('没有读取到当前选择的模型，请先在 DSH 中选择模型。', 'AI_NO_MODEL', 503)
  }
  const prompt = buildBatchCommitPrompt({ repos, truncated })
  let raw = ''
  let finish = null
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(sessionId ? { sessionId } : {}),
      system: '你是一名严谨的软件工程师，负责为跨仓库批量提交写一条中文提交说明。你严格按请求的 XML 标签输出，不输出额外解释。',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.2,
      maxTokens: 800,
      signal,
    })) {
      if (chunk?.type === 'text-delta') raw += chunk.text || ''
      if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ScmError(`AI 请求失败：${error.message}`, 'AI_REQUEST_FAILED', 502, error.stack || '')
  }
  if (finish?.kind === 'error') {
    throw new ScmError(`AI 请求失败：${finish.failure?.message || finish.failure?.code || '未知错误'}`, 'AI_REQUEST_FAILED', 502)
  }
  if (finish?.kind === 'aborted') throw new ScmError('AI 请求已取消。', 'AI_ABORTED', 499)
  if (!raw.trim()) throw new ScmError('AI 没有返回内容。', 'AI_EMPTY', 502)
  const parsed = extractCommitSuggestion(raw)
  if (!parsed.message) {
    throw new ScmError('AI 返回的内容里没有可用的提交说明，请重试。', 'AI_EMPTY', 502, raw)
  }
  return {
    message: parsed.message,
    provider: selection.provider,
    model: selection.model,
    rawLength: raw.length,
  }
}
