import { ScmError } from './util.js'

const MAX_AI_INPUT = 120_000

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

function numberedSection(name, content, limit = 30_000) {
  if (content === null || content === undefined) return ''
  const text = String(content)
  const clipped = text.length > limit ? `${text.slice(0, limit)}\n…（已截断）` : text
  return `\n\n=== ${name} ===\n${clipped}`
}

export function buildConflictPrompt({ path, kind, content, blocks, base, ours, theirs }) {
  const markers = blocks.map(block => [
    `冲突块 #${block.index + 1}（文件第 ${block.startLine}-${block.endLine} 行）`,
    `当前分支 ${block.ours.length} 行：`,
    block.ours.join('\n'),
    `传入分支 ${block.theirs.length} 行：`,
    block.theirs.join('\n'),
  ].join('\n')).join('\n\n')

  const request = [
    `请解决 ${kind === 'svn' ? 'SVN' : 'Git'} 工作副本中的合并冲突。`,
    `文件：${path}`,
    '',
    '目标：生成一个完整、可直接写回文件的解决结果。保留双方真正需要的修改，消除重复逻辑，保持原有代码风格、缩进、换行和编码。不要留下任何冲突标记，不要删除与冲突无关的内容。',
    '',
    '工作区中带冲突标记的文件如下：',
    '```',
    content,
    '```',
    '',
    '冲突块摘要：',
    markers,
    numberedSection('BASE 版本（共同祖先）', base),
    numberedSection('当前分支完整版本', ours),
    numberedSection('传入分支完整版本', theirs),
    '',
    '只返回以下格式，不要解释、不要 Markdown 代码围栏：',
    '<resolved_file>',
    '完整的解决后文件内容',
    '</resolved_file>',
    '<summary>一句中文说明你如何合并</summary>',
  ].join('\n')

  return request
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(block => block?.type === 'text')
      .map(block => block.text || '')
      .join('')
  }
  return ''
}

/**
 * Ask the currently selected DSH model for a complete resolved file.
 * Returns the suggestion; the caller must display it before writing anything.
 */
export async function resolveWithAi({ getLlm, getModel, path, kind, content, blocks, base, ours, theirs, signal }) {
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

  const prompt = buildConflictPrompt({ path, kind, content, blocks, base, ours, theirs })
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
      system: '你是一名严谨的合并冲突解决专家。你只输出请求的 XML 结构，不输出额外解释。',
      messages,
      temperature: 0.1,
      maxTokens: 8000,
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
  if (finish?.kind === 'max-tokens') {
    throw new ScmError('AI 输出达到长度上限，结果不完整，请手动解决或重试。', 'AI_TRUNCATED', 502)
  }
  if (!raw.trim()) {
    throw new ScmError('AI 没有返回内容。', 'AI_EMPTY', 502)
  }

  const { content: resolved, summary } = extractResolution(raw)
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
    rawLength: raw.length,
  }
}
