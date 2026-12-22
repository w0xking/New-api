import { api } from '@/lib/api'

export interface PromptAuditRecord {
  id: number
  created_at: number
  user_id: number
  username: string
  token_id: number
  token_name: string
  model: string
  request_id: string
  ip: string
  path: string
  format: string
  status: number
  prompt_tokens: number
  completion_tokens: number
  quota: number
  request_json: string
  response_json: string
  reply_text: string
  task_id: string
  result_url: string
  local_media_url: string
}

export interface PromptAuditParams {
  p?: number
  page_size?: number
  username?: string
  model?: string
  keyword?: string
  start_timestamp?: number
  end_timestamp?: number
}

export interface PromptAuditResponse {
  success: boolean
  message: string
  data: {
    items: PromptAuditRecord[]
    total: number
    page: number
    page_size: number
  }
}

export async function getPromptAudits(params: PromptAuditParams) {
  const query = new URLSearchParams()
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value))
    }
  })
  const res = await api.get(`/api/prompt-audit?${query.toString()}`)
  return res.data as PromptAuditResponse
}
