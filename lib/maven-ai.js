/**
 * Ask the selected DSH model why a Maven build failed.
 *
 * The repair table in maven-diagnose.js covers the mechanical causes (stale
 * snapshot, cached failure, missing sibling install). It cannot answer "this
 * field is never injected" or "your module imports a class that moved". Those
 * need the source, so this module ships the error lines, the parsed diagnosis
 * and the failing files to the model, and asks for a cause plus an ordered plan.
 *
 * Everything except the stream call is a pure function so the prompt and the
 * parser can be tested without a provider.
 */

import { ScmError } from './util.js'

const MAX_ERROR_LINES = 180
const MAX_SOURCE_CHARS = 26_000
/**
 * Thinking models bill their reasoning against the same completion budget as
 * the answer. 4k was enough for the answer and not always enough for both, and
 * the run ended with `max-tokens` and an empty string — reported as "AI 没有返回
 * 内容", which says nothing about the actual cause.
 */
const MAX_TOKENS = 8_000
const MAX_THINKING_CHARS = 1_500

function tagged(text, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(String(text ?? ''))
  return match ? match[1].trim() : ''
}

/**
 * Keep the lines that explain the failure. `[INFO]` dominates a Maven log —
 * several hundred lines of it can sit between the cause and the [ERROR] that
 * reports it — so the model gets the errors plus build-failure markers only.
 */
export function pickErrorContext(log, limit = MAX_ERROR_LINES) {
  const lines = String(log ?? '').split('\n')
  const picked = lines.filter(line => /\[ERROR\]|\[FATAL\]|BUILD FAILURE|^\s*\[WARNING\].*(?:conflict|duplicate)/i.test(line))
  if (picked.length === 0) return lines.slice(-80).join('\n')
  return picked.slice(-limit).join('\n')
}

export function buildMavenPrompt({ repoName, log, diagnosis, sources = [] }) {
  const errors = pickErrorContext(log)
  const details = diagnosis
    ? [
      `类型：${diagnosis.kind || 'unknown'}`,
      diagnosis.module ? `失败模块：${diagnosis.module}` : '',
      diagnosis.symbols?.length ? `缺失符号：${diagnosis.symbols.join('、')}` : '',
      diagnosis.packages?.length ? `缺失程序包：${diagnosis.packages.join('、')}` : '',
      diagnosis.artifact
        ? `依赖坐标：${diagnosis.artifact.group}:${diagnosis.artifact.artifact}:${diagnosis.artifact.version}`
        : '',
      diagnosis.issues?.length
        ? `报错位置：${diagnosis.issues.slice(0, 8).map(issue => `${issue.file}:${issue.line}`).join('；')}`
        : '',
    ].filter(Boolean).join('\n')
    : '（没有结构化诊断）'

  const sourceText = sources
    .map(source => `=== ${source.path}（第 ${source.line} 行附近）===\n${source.text}`)
    .join('\n\n')
    .slice(0, MAX_SOURCE_CHARS)

  return [
    `仓库 ${repoName || '（未知）'} 的 mvn install 失败了。请判断真正的原因，并给出可以照着做的修复步骤。`,
    '',
    '失败日志里的错误行：',
    '```',
    errors || '（没有 [ERROR] 行）',
    '```',
    '',
    '插件已经解析出的诊断：',
    details,
    '',
    sourceText ? `出错的源码片段：\n${sourceText}` : '（没有读到源码片段，根据日志判断）',
    '',
    '要求：',
    '- 这是多模块 Maven 工程，模块之间通过本地仓库的 jar 依赖。先判断缺的符号/包属于本仓库源码问题，还是另一个模块没有重新 install。',
    '- 如果是另一个模块的问题，明确指出先构建哪个模块，不要只说“重新 install”。',
    '- 步骤要具体到命令或代码改法，不要泛泛而谈。',
    '- 中文回答，不要 Markdown 代码围栏，不要输出与本次失败无关的通用建议。',
    '',
    '只返回以下格式：',
    '<diagnosis>一句话说明根因</diagnosis>',
    '<analysis>2-5 句分析，指出证据在日志/源码的哪一行</analysis>',
    '<steps>',
    '1. 第一步',
    '2. 第二步',
    '</steps>',
    '<files>',
    '相对仓库根的路径:行号',
    '</files>',
  ].join('\n')
}

export function extractAiDiagnosis(raw) {
  const response = String(raw ?? '')
  const cause = tagged(response, 'diagnosis') || tagged(response, 'cause')
  const stepsBlock = tagged(response, 'steps')
  const steps = stepsBlock
    .split('\n')
    .map(line => line.replace(/^\s*(?:\d+[.、)]|[-*])\s*/, '').trim())
    .filter(Boolean)
  const files = tagged(response, 'files')
    .split('\n')
    .map(line => line.replace(/^\s*[-*]\s*/, '').trim())
    .map(line => {
      const match = /^(.+?):(\d+)\s*$/.exec(line)
      return match ? { path: match[1], line: Number(match[2]) } : null
    })
    .filter(Boolean)

  return {
    cause,
    analysis: tagged(response, 'analysis') || (cause ? '' : response.trim()),
    steps,
    files,
  }
}

/**
 * @param {object} input
 * @param {() => any} input.getLlm host llm service
 * @param {() => any} input.getModel selected provider/model
 */
export async function diagnoseWithAi({ getLlm, getModel, repoName, log, diagnosis, sources, signal }) {
  const llm = getLlm?.()
  if (!llm?.stream) {
    throw new ScmError('当前 DSH 没有可用的模型服务，无法用 AI 排查。', 'AI_UNAVAILABLE', 503)
  }
  const selection = getModel?.()
  if (!selection?.provider || !selection?.model) {
    throw new ScmError('没有读取到当前选择的模型，请先在 DSH 中选择模型。', 'AI_NO_MODEL', 503)
  }

  const prompt = buildMavenPrompt({ repoName, log, diagnosis, sources })
  let raw = ''
  let thinking = ''
  let finish = null
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      system: '你是一名资深 Java 与 Maven 构建工程师。你只按请求的 XML 结构回答，结论必须能从给出的日志或源码中得到支持。',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.1,
      maxTokens: MAX_TOKENS,
      signal,
    })) {
      if (chunk?.type === 'text-delta') raw += chunk.text || ''
      // A thinking model can spend the whole budget here. Keeping it means the
      // caller gets "it thought about X" instead of a blank error.
      if (chunk?.type === 'reasoning-delta') thinking += chunk.text || ''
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
  if (finish?.kind === 'aborted') throw new ScmError('AI 请求已取消。', 'AI_ABORTED', 499)

  if (!raw.trim()) {
    const spent = finish?.kind === 'max-tokens'
    if (thinking.trim()) {
      // The model explained itself but never wrote the tagged answer — usually
      // because the answer was cut mid-thought. Show the tail of the reasoning
      // and say so, instead of a red banner with no content.
      return {
        cause: '',
        analysis: thinking.trim().slice(-MAX_THINKING_CHARS),
        steps: [],
        files: [],
        thinkingOnly: true,
        provider: selection.provider,
        model: selection.model,
        truncated: spent,
      }
    }
    throw new ScmError(
      spent
        ? `AI 把 ${MAX_TOKENS} token 全用在思考上了，正文没输出。再点一次，或换一个不带思考的模型。`
        : 'AI 没有返回内容。',
      'AI_EMPTY',
      502,
    )
  }

  return {
    ...extractAiDiagnosis(raw),
    provider: selection.provider,
    model: selection.model,
    truncated: finish?.kind === 'max-tokens',
  }
}
