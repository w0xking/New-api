import type { PromptAuditRecord } from './api'

export interface ToolCallInfo {
  id?: string
  name: string
  args: string
}

export interface ToolResultInfo {
  name: string
  content: string
}

export interface AuditView {
  userQuestion: string
  systemPrompt: string
  modelReply: string
  reasoning: string
  toolCalls: ToolCallInfo[]
  toolResults: ToolResultInfo[]
  availableTools: string[]
  isToolRound: boolean
}

function safeParse(raw: string): any | null {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

// Flatten OpenAI/Anthropic/Responses style content into readable text.
export function contentToText(c: any): string {
  if (c == null) return ''
  if (typeof c === 'string') return c
  if (typeof c === 'number' || typeof c === 'boolean') return String(c)
  if (Array.isArray(c)) {
    return c
      .map((item) => contentToText(item))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof c === 'object') {
    if (typeof c.text === 'string') return c.text
    if (typeof c.output_text === 'string') return c.output_text
    if (typeof c.input_text === 'string') return c.input_text
    if (c.image_url || c.type === 'image' || c.type === 'input_image') {
      return '[图片]'
    }
    if (c.type === 'input_audio' || c.audio_url) return '[音频]'
    if (c.type === 'file' || c.file) return '[文件]'
    if (c.content !== undefined) {
      const nested = contentToText(c.content)
      if (nested) return nested
    }
    if (c.output !== undefined) {
      const nested = contentToText(c.output)
      if (nested) return nested
    }
    try {
      return JSON.stringify(c)
    } catch {
      return ''
    }
  }
  return ''
}

function stripSystemReminders(text: string): string {
  return text
    .replaceAll(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/g, '')
    .trim()
}

function stringifyArgs(raw: unknown): string {
  if (raw == null) return ''
  if (typeof raw === 'string') return raw
  try {
    return JSON.stringify(raw)
  } catch {
    return String(raw)
  }
}

// Task submissions (video/music) put the prompt in different places:
// top-level prompt, OpenAI-style content parts, or an input object.
export function taskPromptText(obj: any): string {
  if (!obj || typeof obj !== 'object') return ''
  const fromValue = (v: any): string => {
    if (v == null) return ''
    if (typeof v === 'string') return v
    if (Array.isArray(v)) {
      return v
        .map((item) => {
          if (typeof item === 'string') return item
          if (item && typeof item === 'object') {
            if (typeof item.text === 'string') return item.text
            if (typeof item.content === 'string') return item.content
          }
          return ''
        })
        .filter(Boolean)
        .join('\n')
    }
    if (typeof v === 'object') {
      if (typeof v.prompt === 'string') return v.prompt
      if (typeof v.text === 'string') return v.text
      if (v.content !== undefined) return fromValue(v.content)
    }
    return ''
  }
  return (
    fromValue(obj.content) ||
    fromValue(obj.prompt) ||
    fromValue(obj.input) ||
    fromValue(obj.instances) ||
    fromValue(obj.lyrics) ||
    fromValue(obj.gpt_description_prompt)
  ).trim()
}

function extractRequestMessages(obj: any): any[] {
  if (Array.isArray(obj?.messages)) return obj.messages
  if (Array.isArray(obj?.input)) return obj.input
  if (Array.isArray(obj?.contents)) return obj.contents
  return []
}

function extractUserQuestion(obj: any, msgs: any[]): string {
  // Explicit WorkBuddy wrapper: use the last <user_query> block (current turn).
  let tagged = ''
  for (const m of msgs) {
    if (m?.role !== 'user') continue
    const text = contentToText(m.content ?? m.text)
    const matches = [...text.matchAll(/<user_query[^>]*>([\s\S]*?)<\/user_query>/g)]
    for (const match of matches) {
      if (match[1]?.trim()) tagged = match[1].trim()
    }
  }
  if (tagged) return tagged

  // Otherwise the last genuine user message, skipping pure reminder wrappers
  // and search-result payloads injected as user content by agent runtimes.
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m?.role !== 'user') continue
    const text = stripSystemReminders(contentToText(m.content ?? m.text))
    if (!text) continue
    if (/^#?\s*Search Results for/i.test(text)) continue
    if (text.startsWith('Stdout:')) continue
    return text
  }

  if (typeof obj?.input === 'string' && obj.input.trim()) return obj.input.trim()
  if (typeof obj?.query === 'string' && obj.query.trim()) return obj.query.trim()
  if (typeof obj?.prompt === 'string' && obj.prompt.trim()) return obj.prompt.trim()
  const taskPrompt = taskPromptText(obj)
  if (taskPrompt) return taskPrompt
  return ''
}

function extractSystemPrompt(obj: any, msgs: any[]): string {
  const parts: string[] = []
  if (typeof obj?.system === 'string' && obj.system.trim()) {
    parts.push(obj.system.trim())
  } else if (Array.isArray(obj?.system)) {
    const text = contentToText(obj.system)
    if (text.trim()) parts.push(text.trim())
  }
  if (typeof obj?.instructions === 'string' && obj.instructions.trim()) {
    parts.push(obj.instructions.trim())
  }
  for (const m of msgs) {
    const role = String(m?.role ?? m?.type ?? '')
    if (role !== 'system' && role !== 'developer') continue
    const text = contentToText(m.content ?? m.text)
    if (text.trim()) parts.push(text.trim())
  }
  return parts.join('\n\n')
}

function extractAvailableTools(obj: any): string[] {
  const tools = obj?.tools
  if (!Array.isArray(tools)) return []
  const names: string[] = []
  for (const tool of tools) {
    const name =
      tool?.function?.name ||
      tool?.name ||
      (tool?.type && tool.type !== 'function' ? tool.type : '')
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

interface RawToolCall {
  id?: string
  name: string
  args: string
}

function collectToolCallsFromArray(
  arr: any[],
  map: Map<string, RawToolCall>
): void {
  arr.forEach((tc: any, idx: number) => {
    if (!tc) return
    const fn = tc.function ?? tc
    const key = String(tc.index ?? tc.id ?? idx)
    const current =
      map.get(key) ?? { id: tc.id ? String(tc.id) : undefined, name: '', args: '' }
    if (tc.id) current.id = String(tc.id)
    const name = typeof fn.name === 'string' ? fn.name : ''
    if (name) {
      if (!current.name) current.name = name
      else if (current.name !== name) current.name += name
    }
    const args = fn.arguments ?? fn.parameters ?? tc.input ?? tc.args
    if (args !== undefined && args !== null) {
      current.args += stringifyArgs(args)
    }
    map.set(key, current)
  })
}

interface ParsedResponse {
  text: string
  reasoning: string
  toolCalls: RawToolCall[]
  error: string
}

function mergeResponseChunk(j: any, acc: ParsedResponse, toolMap: Map<string, RawToolCall>): void {
  if (!j || typeof j !== 'object') return
  if (typeof j.error === 'string') {
    acc.error = j.error
  } else if (j.error && typeof j.error.message === 'string') {
    acc.error = j.error.message
  }

  // OpenAI chat/completions (stream delta or whole message).
  if (Array.isArray(j.choices)) {
    for (const choice of j.choices) {
      const part = choice?.delta ?? choice?.message
      if (!part) continue
      if (typeof part.content === 'string') acc.text += part.content
      else if (Array.isArray(part.content)) acc.text += contentToText(part.content)
      if (typeof part.reasoning_content === 'string') acc.reasoning += part.reasoning_content
      else if (typeof part.reasoning === 'string') acc.reasoning += part.reasoning
      if (Array.isArray(part.tool_calls)) collectToolCallsFromArray(part.tool_calls, toolMap)
      if (part.function_call) {
        const fc = part.function_call
        const key = 'legacy-function-call'
        const current = toolMap.get(key) ?? { name: String(fc.name ?? ''), args: '' }
        if (fc.name) current.name = String(fc.name)
        if (typeof fc.arguments === 'string') current.args += fc.arguments
        toolMap.set(key, current)
      }
    }
    return
  }

  // Anthropic Messages / OpenAI Responses output blocks.
  if (Array.isArray(j.content)) {
    for (const block of j.content) {
      if (!block) continue
      if ((block.type === 'text' || block.type === 'output_text') && typeof block.text === 'string') {
        acc.text += block.text
      }
      if (block.type === 'message' && block.content) acc.text += contentToText(block.content)
      if (block.type === 'thinking' && typeof block.thinking === 'string') {
        acc.reasoning += block.thinking
      }
      if (block.type === 'tool_use' && block.name) {
        collectToolCallsFromArray([block], toolMap)
      }
      if (block.type === 'function_call' && block.name) {
        collectToolCallsFromArray(
          [{ id: block.call_id, function: { name: block.name, arguments: block.arguments } }],
          toolMap
        )
      }
    }
    return
  }

  // Gemini generateContent response.
  const parts = j.candidates?.[0]?.content?.parts
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (typeof part?.text === 'string') acc.text += part.text
      if (part?.functionCall) {
        const fc = part.functionCall
        collectToolCallsFromArray([{ function: { name: fc.name, arguments: fc.args } }], toolMap)
      }
    }
  }
  if (typeof j.output_text === 'string') acc.text += j.output_text
  if (Array.isArray(j.output)) mergeResponseChunk({ content: j.output }, acc, toolMap)
}

function parseResponseBody(raw: string): ParsedResponse {
  const acc: ParsedResponse = { text: '', reasoning: '', toolCalls: [], error: '' }
  const toolMap = new Map<string, RawToolCall>()
  const s = (raw ?? '').trim()
  if (!s) return acc

  const handleJson = (chunk: unknown) => {
    if (typeof chunk === 'string') {
      const text = chunk.trim()
      if (!text || text === '[DONE]') return
      try {
        mergeResponseChunk(JSON.parse(text), acc, toolMap)
      } catch {
        // Non-JSON data line; ignore.
      }
      return
    }
    mergeResponseChunk(chunk, acc, toolMap)
  }

  if (s.includes('data:') || s.startsWith('event:')) {
    for (const line of s.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      handleJson(trimmed.slice(5).trim())
    }
  } else {
    try {
      mergeResponseChunk(JSON.parse(s), acc, toolMap)
    } catch {
      // Not JSON at all; keep raw below as fallback.
      acc.text = s
    }
  }

  acc.toolCalls = [...toolMap.values()].filter((c) => c.name || c.args)
  return acc
}

// Fallback when the raw response is missing: parse labels generated by the
// backend's extractReplyText such as `[调用工具 WebSearch] {...}`.
function parseToolLabels(replyText: string): ToolCallInfo[] {
  const calls: ToolCallInfo[] = []
  const lines = (replyText ?? '').split('\n')
  for (const line of lines) {
    const match = line.match(/^\[调用工具\s*([^\]]*)\]\s*(.*)$/)
    if (!match) continue
    calls.push({ name: match[1].trim() || 'tool', args: match[2].trim() })
  }
  return calls
}

function extractToolResults(obj: any, msgs: any[]): ToolResultInfo[] {
  // Map call ids to names from assistant history.
  const namesById = new Map<string, string>()
  for (const m of msgs) {
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id && tc?.function?.name) namesById.set(String(tc.id), String(tc.function.name))
      }
    }
    if (m?.type === 'function_call' && m.call_id && m.name) {
      namesById.set(String(m.call_id), String(m.name))
    }
  }

  const results: ToolResultInfo[] = []
  // Only the trailing tool responses belong to the current round; earlier ones
  // are already represented by their own audit rows.
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    const role = String(m?.role ?? m?.type ?? '')
    const isToolMsg = role === 'tool' || role === 'function' || role === 'function_call_output'
    if (!isToolMsg) break
    const callId = m?.tool_call_id ?? m?.call_id
    const name =
      m?.name ||
      (callId ? namesById.get(String(callId)) : '') ||
      (role === 'function' ? m?.name : '') ||
      'tool'
    const content = contentToText(m?.content ?? m?.output)
    results.unshift({ name: String(name), content })
  }
  return results
}

export function buildAuditView(r: PromptAuditRecord): AuditView {
  const requestObj = safeParse(r.request_json)
  const msgs = extractRequestMessages(requestObj)

  const userQuestion = extractUserQuestion(requestObj, msgs)
  const systemPrompt = extractSystemPrompt(requestObj, msgs)
  const availableTools = extractAvailableTools(requestObj)

  const response = parseResponseBody(r.response_json)
  const fallbackReply = r.reply_text || ''
  const genericErrorFallback = fallbackReply.startsWith('[ERROR]')

  let modelReply = response.text.trim()
  if (!modelReply && !response.toolCalls.length) {
    if (fallbackReply && !fallbackReply.startsWith('[调用工具')) {
      modelReply = fallbackReply
    }
  }
  if (!modelReply && response.error) {
    modelReply = `[ERROR] ${response.error}`
  }
  if (!modelReply && genericErrorFallback) {
    modelReply = fallbackReply
  }

  const toolCalls: ToolCallInfo[] = response.toolCalls.map((c) => ({
    id: c.id,
    name: c.name || 'tool',
    args: c.args,
  }))
  if (toolCalls.length === 0 && fallbackReply.startsWith('[调用工具')) {
    toolCalls.push(...parseToolLabels(fallbackReply))
  }

  const toolResults = extractToolResults(requestObj, msgs)
  const isTask = r.format === 'task' || Boolean(r.task_id) || Boolean(r.result_url)
  const isToolRound =
    toolCalls.length > 0 ||
    msgs.some((m) => m?.role === 'tool') ||
    (!isTask && !modelReply && fallbackReply.startsWith('[调用工具'))

  return {
    userQuestion,
    systemPrompt,
    modelReply,
    reasoning: response.reasoning.trim(),
    toolCalls,
    toolResults,
    availableTools,
    isToolRound,
  }
}

export function formatToolArgs(raw: string): string {
  const s = (raw ?? '').trim()
  if (!s) return ''
  try {
    return JSON.stringify(JSON.parse(s), null, 2)
  } catch {
    return s
  }
}
