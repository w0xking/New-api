import { describe, expect, it } from 'vitest'

import type { PromptAuditRecord } from '../api'
import { buildAuditView, formatToolArgs } from '../parse'

function record(overrides: Partial<PromptAuditRecord>): PromptAuditRecord {
  return {
    id: 1,
    created_at: 0,
    user_id: 1,
    username: 'admin',
    token_id: 1,
    token_name: 'default',
    model: 'grok-4.7',
    request_id: 'req-1',
    ip: '127.0.0.1',
    path: '/v1/chat/completions',
    format: 'openai',
    prompt_tokens: 10,
    completion_tokens: 5,
    quota: 100,
    status: 200,
    request_json: '',
    response_json: '',
    reply_text: '',
    task_id: '',
    result_url: '',
    local_media_url: '',
    ...overrides,
  }
}

describe('buildAuditView', () => {
  it('separates user question, system prompt and streamed tool calls', () => {
    const request = {
      model: 'grok-4.7',
      stream: true,
      tools: [
        { type: 'function', function: { name: 'WebSearch' } },
        { type: 'function', function: { name: 'Bash' } },
      ],
      messages: [
        { role: 'system', content: 'You are a careful agent.' },
        {
          role: 'user',
          content:
            '<system-reminder>\ninternal state\n</system-reminder>\n<user_query>今日新闻</user_query>',
        },
      ],
    }
    const sse = [
      'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","function":{"name":"WebSearch","arguments":"{\\"query\\":"}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"今日新闻\\"}"}}]},"finish_reason":"tool_calls"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}',
      'data: [DONE]',
    ].join('\n')

    const view = buildAuditView(
      record({
        request_json: JSON.stringify(request),
        response_json: sse,
        reply_text: '[调用工具 WebSearch args={"query":"今日新闻"}]',
      })
    )

    expect(view.userQuestion).toBe('今日新闻')
    expect(view.systemPrompt).toBe('You are a careful agent.')
    expect(view.availableTools).toEqual(['WebSearch', 'Bash'])
    expect(view.toolCalls).toEqual([
      { id: 'call_1', name: 'WebSearch', args: '{"query":"今日新闻"}' },
    ])
    expect(formatToolArgs(view.toolCalls[0].args)).toBe(
      '{\n  "query": "今日新闻"\n}'
    )
    expect(view.modelReply).toBe('')
    expect(view.isToolRound).toBe(true)
  })

  it('extracts final reply and trailing tool results', () => {
    const request = {
      model: 'grok-4.7',
      messages: [
        { role: 'system', content: 'Agent instructions' },
        {
          role: 'user',
          content: '<user_query>帮我总结今天的新闻</user_query>',
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_abc',
              type: 'function',
              function: { name: 'WebSearch', arguments: '{"query":"today"}' },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_abc',
          content: '# Search Results for today\n1. headline',
        },
      ],
    }
    const sse = [
      'data: {"choices":[{"delta":{"content":"**今日要闻**"}}]}',
      'data: {"choices":[{"delta":{"content":"\\n\\n- 第一条"}}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":8}}',
      'data: [DONE]',
    ].join('\n')

    const view = buildAuditView(
      record({
        request_json: JSON.stringify(request),
        response_json: sse,
      })
    )

    expect(view.userQuestion).toBe('帮我总结今天的新闻')
    expect(view.systemPrompt).toBe('Agent instructions')
    expect(view.modelReply).toBe('**今日要闻**\n\n- 第一条')
    expect(view.toolCalls).toEqual([])
    expect(view.toolResults).toEqual([
      { name: 'WebSearch', content: '# Search Results for today\n1. headline' },
    ])
  })

  it('parses non-stream JSON replies and task prompts', () => {
    const view = buildAuditView(
      record({
        format: 'task',
        request_json: JSON.stringify({
          model: 'seedance',
          content: [{ type: 'text', text: '一只猫在海边奔跑' }],
        }),
        response_json: JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '视频任务已提交' } }],
        }),
      })
    )

    expect(view.userQuestion).toBe('一只猫在海边奔跑')
    expect(view.modelReply).toBe('视频任务已提交')
    expect(view.systemPrompt).toBe('')
    expect(view.toolCalls).toEqual([])
  })
})
