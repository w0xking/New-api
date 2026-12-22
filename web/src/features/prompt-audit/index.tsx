import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SectionPageLayout } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import dayjs from '@/lib/dayjs'
import { cn } from '@/lib/utils'

import { getPromptAudits, type PromptAuditRecord } from './api'

function prettyJSON(raw: string): string {
  if (!raw) return ''
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

// Join text parts of a task submission. Video/music models put the prompt in
// different places: top-level prompt, OpenAI-style content parts, or an input
// object carrying prompt/messages.
function textFromValue(v: any): string {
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
  if (v && typeof v === 'object') {
    if (typeof v.prompt === 'string') return v.prompt
    if (typeof v.text === 'string') return v.text
    if (v.content !== undefined) return textFromValue(v.content)
  }
  return ''
}

function taskPrompt(raw: string): string {
  try {
    const obj = JSON.parse(raw)
    const text =
      textFromValue(obj?.content) ||
      textFromValue(obj?.prompt) ||
      textFromValue(obj?.input) ||
      textFromValue(obj?.instances) ||
      textFromValue(obj?.lyrics) ||
      textFromValue(obj?.gpt_description_prompt)
    return text.trim().slice(0, 160)
  } catch {
    return ''
  }
}

function isTaskRecord(r: PromptAuditRecord): boolean {
  return r.format === 'task' || Boolean(r.task_id) || Boolean(r.result_url)
}

// Prefer the locally archived copy (signed URL that survives upstream link
// expiry) and fall back to the upstream result URL.
function playbackURL(r: PromptAuditRecord): string {
  return r.local_media_url || r.result_url
}

// Prefer the real user question over tool/search result payloads. WorkBuddy and
// similar agents wrap the user's text in <user_query>; tool rounds otherwise end
// with long "# Search Results ..." messages that hide what the user actually sent.
function messagePreview(raw: string): string {
  try {
    const obj = JSON.parse(raw)
    const msgs = obj?.messages || obj?.contents || obj?.input
    if (Array.isArray(msgs) && msgs.length) {
      const textOf = (m: any): string => {
        let c = m?.content ?? m ?? ''
        if (Array.isArray(c)) c = c.map((x: any) => x?.text ?? x?.content ?? '').join(' ')
        return String(c ?? '')
      }
      // 1) Explicit <user_query> tag (WorkBuddy agent style).
      for (const m of msgs) {
        if (m?.role !== 'user') continue
        const match = textOf(m).match(/<user_query>([\s\S]*?)<\/user_query>/)
        if (match && match[1].trim()) return match[1].trim().slice(0, 160)
      }
      // 2) First genuine user message that is not a system-reminder wrapper.
      for (const m of msgs) {
        if (m?.role !== 'user') continue
        const t = textOf(m).trim()
        if (t && !t.startsWith('<system-reminder')) return t.slice(0, 160)
      }
      // 3) Fallback: last message with reminders stripped.
      const last = textOf(msgs[msgs.length - 1])
      return last.replace(/<system-reminder[\s\S]*?<\/system-reminder>/g, '').trim().slice(0, 160)
    }
    // Task submissions (video/music): prompt may live in content parts.
    if (obj?.content !== undefined || obj?.prompt !== undefined || obj?.input !== undefined) {
      const promptText = taskPrompt(raw)
      if (promptText) return promptText
    }
    return String(obj?.prompt ?? obj?.query ?? '').slice(0, 160)
  } catch {
    return raw.slice(0, 160)
  }
}

// Distinguish tool/search rounds from normal assistant turns so the audit list
// and detail view explain why a row has no visible text reply.
function requestRoundKind(raw: string): 'tool' | 'normal' {
  try {
    const obj = JSON.parse(raw)
    const msgs = obj?.messages || []
    if (!Array.isArray(msgs) || msgs.length === 0) return 'normal'
    const last = msgs[msgs.length - 1]
    const role = String(last?.role ?? '')
    let c = last?.content ?? ''
    if (Array.isArray(c)) c = c.map((x: any) => x?.text ?? x?.content ?? '').join(' ')
    const text = String(c ?? '')
    if (role === 'tool') return 'tool'
    if (/^#?\s*Search Results for/i.test(text.trim())) return 'tool'
    return 'normal'
  } catch {
    return 'normal'
  }
}

// Pretty-print a captured response. SSE streams are shown as formatted
// data lines; plain JSON is indented as usual.
function prettyResponse(raw: string): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  if (trimmed.includes('data:') || trimmed.startsWith('event:')) {
    return trimmed
      .split('\n')
      .map((line) => {
        const t = line.trim()
        if (!t.startsWith('data:')) return t
        const payload = t.slice(5).trim()
        if (!payload || payload === '[DONE]') return `data: ${payload}`
        try {
          return `data: ${JSON.stringify(JSON.parse(payload), null, 2)}`
        } catch {
          return t
        }
      })
      .join('\n')
  }
  return prettyJSON(raw)
}

// Chat-style rendering of messages when the request carries a messages array.
function ChatMessages({ raw }: { raw: string }) {
  let msgs: unknown = null
  try {
    const obj = JSON.parse(raw)
    msgs = obj?.messages || obj?.contents || obj?.input
  } catch {
    // not JSON
  }
  if (!Array.isArray(msgs) || msgs.length === 0) {
    return (
      <pre className='bg-muted m-0 overflow-auto rounded-md p-3 text-xs whitespace-pre-wrap'>
        {prettyJSON(raw) || '-'}
      </pre>
    )
  }
  return (
    <div className='flex flex-col gap-2'>
      {(msgs as any[]).map((m, i) => {
        const role = String(m?.role ?? m?.type ?? 'msg')
        let content = m?.content ?? m?.text ?? ''
        if (Array.isArray(content)) {
          content = content
            .map((x: any) => x?.text ?? x?.content ?? '')
            .join('\n')
        }
        const isUser = role === 'user'
        return (
          <div
            key={i}
            className={cn(
              'max-w-[85%] rounded-lg px-3 py-2 text-xs whitespace-pre-wrap',
              isUser ? 'bg-primary text-primary-foreground ml-auto' : 'bg-muted'
            )}
          >
            <div className={cn('mb-1 text-[10px] font-semibold uppercase opacity-70')}>
              {role}
            </div>
            <div>{String(content ?? '')}</div>
          </div>
        )
      })}
    </div>
  )
}

const FIELD_OPTIONS = [
  { key: 'id', label: 'ID' },
  { key: 'created_at', label: 'Time' },
  { key: 'username', label: 'Username' },
  { key: 'token_name', label: 'Token' },
  { key: 'model', label: 'Model' },
  { key: 'prompt_tokens', label: 'Prompt Tokens' },
  { key: 'completion_tokens', label: 'Completion Tokens' },
  { key: 'quota', label: 'Quota' },
  { key: 'status', label: 'Status' },
  { key: 'ip', label: 'IP' },
  { key: 'path', label: 'Path' },
  { key: 'format', label: 'Format' },
  { key: 'request_id', label: 'Request ID' },
  { key: 'task_id', label: 'Task ID' },
  { key: 'result_url', label: 'Video URL' },
  { key: 'reply_text', label: 'Reply' },
  { key: 'request_json', label: 'Request JSON' },
  { key: 'response_json', label: 'Response JSON' },
] as const

type FieldKey = (typeof FIELD_OPTIONS)[number]['key']

const DEFAULT_EXPORT_FIELDS: FieldKey[] = [
  'id',
  'created_at',
  'username',
  'token_name',
  'model',
  'prompt_tokens',
  'completion_tokens',
  'quota',
  'status',
  'task_id',
  'result_url',
  'reply_text',
]

function csvEscape(value: unknown): string {
  let s = value === undefined || value === null ? '' : String(value)
  if (typeof value === 'number' && value > 1e9) s = dayjs.unix(value).format('YYYY-MM-DD HH:mm:ss')
  return `"${s.replace(/"/g, '""')}"`
}

function exportCSV(records: PromptAuditRecord[], fields: FieldKey[]) {
  if (fields.length === 0 || records.length === 0) return
  const header = fields.map((f) => csvEscape(f)).join(',')
  const rows = records.map((r) =>
    fields.map((f) => csvEscape((r as any)[f])).join(',')
  )
  const blob = new Blob(['\uFEFF' + [header, ...rows].join('\r\n')], {
    type: 'text/csv;charset=utf-8;',
  })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `prompt-audit-${Date.now()}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

function MetaItem({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className='min-w-0'>
      <div className='text-muted-foreground text-[11px]'>{label}</div>
      <div className={cn('truncate text-sm', mono && 'font-mono tabular-nums')} title={value}>
        {value || '-'}
      </div>
    </div>
  )
}

export function PromptAuditPage() {
  const { t } = useTranslation()
  const [page, setPage] = useState(1)
  const pageSize = 15
  const [username, setUsername] = useState('')
  const [model, setModel] = useState('')
  const [keyword, setKeyword] = useState('')
  const [applied, setApplied] = useState({ username: '', model: '', keyword: '' })
  const [detail, setDetail] = useState<PromptAuditRecord | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFields, setExportFields] = useState<FieldKey[]>(DEFAULT_EXPORT_FIELDS)
  const [exportAll, setExportAll] = useState(false)

  const query = useQuery({
    queryKey: ['prompt-audit', page, applied, exportAll],
    queryFn: async () =>
      (
        await getPromptAudits({
          p: page,
          page_size: exportAll ? 100000 : pageSize,
          ...applied,
        })
      ).data,
    placeholderData: keepPreviousData,
  })

  useEffect(() => {
    setPage(1)
  }, [applied])

  const records = query.data?.items ?? []
  const total = query.data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  const shownRecords = useMemo(
    () => (exportAll ? records : records.slice(0, pageSize)),
    [records, exportAll]
  )

  const toggleExportField = (key: FieldKey) => {
    setExportFields((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    )
  }

  const fieldLabel = (key: FieldKey) => {
    const opt = FIELD_OPTIONS.find((f) => f.key === key)
    return opt ? t(opt.label) : key
  }

  return (
    <SectionPageLayout fixedContent>
      <SectionPageLayout.Title>{t('Prompt Audit')}</SectionPageLayout.Title>
      <SectionPageLayout.Actions>
        <div className='flex flex-wrap items-center gap-2'>
          <Input
            className='w-36'
            placeholder={t('Username')}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
          <Input
            className='w-32'
            placeholder={t('Model')}
            value={model}
            onChange={(e) => setModel(e.target.value)}
          />
          <Input
            className='w-44'
            placeholder={t('Keyword in content')}
            value={keyword}
            onKeyDown={(e) => {
              if (e.key === 'Enter') setApplied({ username, model, keyword })
            }}
            onChange={(e) => setKeyword(e.target.value)}
          />
          <Button size='sm' onClick={() => setApplied({ username, model, keyword })}>
            {t('Search')}
          </Button>
          <Button
            size='sm'
            variant={exportOpen ? 'default' : 'outline'}
            onClick={() => setExportOpen((v) => !v)}
          >
            {t('Export')}
          </Button>
        </div>
      </SectionPageLayout.Actions>
      <SectionPageLayout.Content>
        <div className='flex h-full min-h-0 flex-col gap-3'>
          {exportOpen && (
            <div className='bg-card rounded-lg border p-3'>
              <div className='mb-2 flex flex-wrap items-center justify-between gap-2'>
                <div className='flex flex-col'>
                  <span className='text-sm font-semibold'>{t('Export fields')}</span>
                  <span className='text-muted-foreground text-xs'>
                    {t('Select fields for CSV export')}
                  </span>
                </div>
                <div className='flex items-center gap-4'>
                  <label className='flex cursor-pointer items-center gap-2 text-xs'>
                    <Checkbox
                      checked={exportAll}
                      onCheckedChange={(v) => setExportAll(Boolean(v))}
                    />
                    {t('All records')} ({total})
                  </label>
                  <button
                    className='text-muted-foreground hover:text-foreground text-xs underline'
                    onClick={() => setExportFields(FIELD_OPTIONS.map((f) => f.key))}
                  >
                    {t('Select all')}
                  </button>
                  <button
                    className='text-muted-foreground hover:text-foreground text-xs underline'
                    onClick={() => setExportFields([])}
                  >
                    {t('Clear')}
                  </button>
                </div>
              </div>
              <div className='flex flex-wrap gap-x-5 gap-y-2'>
                {FIELD_OPTIONS.map((f) => (
                  <label key={f.key} className='flex cursor-pointer items-center gap-2 text-xs'>
                    <Checkbox
                      checked={exportFields.includes(f.key)}
                      onCheckedChange={() => toggleExportField(f.key)}
                    />
                    {t(f.label)}
                  </label>
                ))}
              </div>
              <div className='mt-3 flex items-center gap-3'>
                <Button
                  size='sm'
                  disabled={exportFields.length === 0 || shownRecords.length === 0}
                  onClick={() => exportCSV(shownRecords, exportFields)}
                >
                  {t('Download CSV')} ({shownRecords.length} {t('Total')}, {exportFields.length}{' '}
                  {t('Fields to export')})
                </Button>
                {exportFields.length === 0 && (
                  <span className='text-destructive text-xs'>{t('Select all')}</span>
                )}
              </div>
            </div>
          )}
          <div className='bg-card min-h-0 flex-1 overflow-auto rounded-lg border'>
            <table className='w-full border-collapse text-sm'>
              <thead className='bg-muted sticky top-0 z-10 text-left'>
                <tr>
                  <th className='p-2.5 font-medium'>{t('Time')}</th>
                  <th className='p-2.5 font-medium'>{t('User')}</th>
                  <th className='p-2.5 font-medium'>{t('Model')}</th>
                  <th className='p-2.5 font-medium'>{t('Usage')}</th>
                  <th className='p-2.5 font-medium'>{t('Sent content')}</th>
                  <th className='p-2.5 font-medium'>{t('Reply content')}</th>
                  <th className='p-2.5 font-medium'>{t('Status')}</th>
                </tr>
              </thead>
              <tbody>
                {shownRecords.map((r) => (
                  <tr
                    key={r.id}
                    className='cursor-pointer border-t transition-colors hover:bg-muted/50'
                    onClick={() => setDetail(r)}
                  >
                    <td className='text-muted-foreground p-2.5 font-mono text-xs whitespace-nowrap tabular-nums'>
                      {dayjs.unix(r.created_at).format('YYYY-MM-DD HH:mm:ss')}
                    </td>
                    <td className='p-2.5'>
                      <div className='font-medium'>{r.username || '-'}</div>
                      <div className='text-muted-foreground text-xs'>{r.token_name || '-'}</div>
                    </td>
                    <td className='p-2.5'>
                      <div className='flex flex-wrap items-center gap-1'>
                        <Badge variant='secondary'>{r.model || '-'}</Badge>
                        {isTaskRecord(r) && (
                          <Badge variant='outline' className='text-[10px]'>
                            {t('Video task')}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className='p-2.5 font-mono text-xs whitespace-nowrap tabular-nums'>
                      {r.prompt_tokens}/{r.completion_tokens}
                    </td>
                    <td className='max-w-md p-2.5 truncate'>
                      <div className='flex items-center gap-1.5'>
                        {requestRoundKind(r.request_json) === 'tool' && (
                          <Badge variant='outline' className='shrink-0 text-[10px]'>
                            {t('Tool round')}
                          </Badge>
                        )}
                        <span className='truncate'>{messagePreview(r.request_json)}</span>
                      </div>
                    </td>
                    <td className='text-muted-foreground max-w-md p-2.5 truncate'>
                      {playbackURL(r) ? (
                        <span className='inline-flex items-center gap-1.5'>
                          <a
                            href={playbackURL(r)}
                            target='_blank'
                            rel='noreferrer'
                            className='text-primary underline decoration-dotted underline-offset-2'
                            title={playbackURL(r)}
                            onClick={(e) => e.stopPropagation()}
                          >
                            {t('View video')}
                          </a>
                          {r.local_media_url && (
                            <Badge variant='secondary' className='shrink-0 text-[10px]'>
                              {t('Saved locally')}
                            </Badge>
                          )}
                        </span>
                      ) : (
                        r.reply_text?.slice(0, 160) || '-'
                      )}
                    </td>
                    <td className='p-2.5'>
                      <Badge variant={r.status >= 200 && r.status < 300 ? 'default' : 'destructive'}>
                        {r.status}
                      </Badge>
                    </td>
                  </tr>
                ))}
                {shownRecords.length === 0 && !query.isLoading && (
                  <tr>
                    <td colSpan={7} className='text-muted-foreground p-10 text-center'>
                      {t('No records')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className='flex shrink-0 items-center justify-between px-1'>
            <span className='text-muted-foreground text-xs'>
              {t('Total')} {total} · {t('Page')} {page}/{totalPages}
            </span>
            <div className='flex gap-2'>
              <Button
                size='sm'
                variant='outline'
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                {t('Prev')}
              </Button>
              <Button
                size='sm'
                variant='outline'
                disabled={page >= totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                {t('Next page')}
              </Button>
            </div>
          </div>
        </div>

        {detail && (
          <div
            className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]'
            onClick={() => setDetail(null)}
          >
            <div
              className='bg-background flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border shadow-2xl'
              onClick={(e) => e.stopPropagation()}
            >
              <div className='flex items-center justify-between border-b px-5 py-4'>
                <div className='flex items-center gap-3'>
                  <Badge variant='secondary'>#{detail.id}</Badge>
                  {requestRoundKind(detail.request_json) === 'tool' && (
                    <Badge variant='outline' className='text-[10px]'>
                      {t('Tool round')}
                    </Badge>
                  )}
                  {isTaskRecord(detail) && (
                    <Badge variant='outline' className='text-[10px]'>
                      {t('Video task')}
                    </Badge>
                  )}
                  <h2 className='text-base font-semibold'>
                    {t('Log Details')} · {dayjs.unix(detail.created_at).format('YYYY-MM-DD HH:mm:ss')}
                  </h2>
                </div>
                <Button size='sm' variant='ghost' onClick={() => setDetail(null)}>
                  {t('Close')}
                </Button>
              </div>
              <div className='grid grid-cols-2 gap-x-6 gap-y-3 border-b px-5 py-4 sm:grid-cols-4'>
                <MetaItem label={t('Username')} value={detail.username} />
                <MetaItem label={t('Token')} value={detail.token_name} />
                <MetaItem label={t('Model')} value={detail.model} />
                <MetaItem
                  label={t('Usage')}
                  value={`${detail.prompt_tokens} / ${detail.completion_tokens} (${t('Quota')} ${detail.quota})`}
                  mono
                />
                <MetaItem label={t('IP')} value={detail.ip} mono />
                <MetaItem label={t('Status')} value={String(detail.status)} mono />
                <MetaItem label={t('Format')} value={detail.format} />
                <MetaItem label={t('Request ID')} value={detail.request_id} mono />
                {detail.task_id && <MetaItem label={t('Task ID')} value={detail.task_id} mono />}
              </div>
              <div className='min-h-0 flex-1 overflow-auto px-5 py-4'>
                <Tabs defaultValue={isTaskRecord(detail) ? 'video' : 'chat'}>
                  <TabsList>
                    {isTaskRecord(detail) && (
                      <TabsTrigger value='video'>{t('Video preview')}</TabsTrigger>
                    )}
                    <TabsTrigger value='chat'>{t('Conversation')}</TabsTrigger>
                    <TabsTrigger value='request'>{t('Request JSON')}</TabsTrigger>
                    <TabsTrigger value='response'>{t('Response JSON')}</TabsTrigger>
                    <TabsTrigger value='reply'>{t('Reply')}</TabsTrigger>
                  </TabsList>
                  {isTaskRecord(detail) && (
                    <TabsContent value='video' className='mt-3'>
                      {playbackURL(detail) ? (
                        <div className='flex flex-col gap-3'>
                          <div className='overflow-hidden rounded-md border bg-black'>
                            <video
                              controls
                              preload='metadata'
                              src={playbackURL(detail)}
                              className='max-h-[55vh] w-full'
                            />
                          </div>
                          <div className='flex flex-wrap items-center gap-2 text-xs'>
                            <span className='text-muted-foreground'>{t('Video URL')}:</span>
                            <a
                              href={playbackURL(detail)}
                              target='_blank'
                              rel='noreferrer'
                              className='text-primary break-all underline decoration-dotted underline-offset-2'
                            >
                              {playbackURL(detail)}
                            </a>
                            {detail.local_media_url && (
                              <Badge variant='secondary' className='text-[10px]'>
                                {t('Saved locally')}
                              </Badge>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className='bg-muted text-muted-foreground flex flex-col gap-1 rounded-md p-3 text-xs'>
                          <span>{detail.reply_text || '-'}</span>
                          {detail.task_id ? <span>{t('Video pending hint')}</span> : null}
                        </div>
                      )}
                    </TabsContent>
                  )}
                  <TabsContent value='chat' className='mt-3'>
                    <ChatMessages raw={detail.request_json} />
                  </TabsContent>
                  <TabsContent value='request' className='mt-3'>
                    <pre className='bg-muted m-0 max-h-[55vh] overflow-auto rounded-md p-3 text-xs whitespace-pre-wrap'>
                      {prettyJSON(detail.request_json) || '-'}
                    </pre>
                  </TabsContent>
                  <TabsContent value='response' className='mt-3'>
                    <pre className='bg-muted m-0 max-h-[55vh] overflow-auto rounded-md p-3 text-xs whitespace-pre-wrap'>
                      {prettyResponse(detail.response_json) || '-'}
                    </pre>
                  </TabsContent>
                  <TabsContent value='reply' className='mt-3'>
                    {detail.reply_text ? (
                      <pre className='bg-muted m-0 max-h-[55vh] overflow-auto rounded-md p-3 text-xs whitespace-pre-wrap'>
                        {detail.reply_text}
                      </pre>
                    ) : (
                      <div className='bg-muted text-muted-foreground m-0 rounded-md p-3 text-xs'>
                        {requestRoundKind(detail.request_json) === 'tool'
                          ? t('Tool round no reply hint')
                          : '-'}
                      </div>
                    )}
                  </TabsContent>
                </Tabs>
              </div>
            </div>
          </div>
        )}
      </SectionPageLayout.Content>
    </SectionPageLayout>
  )
}
