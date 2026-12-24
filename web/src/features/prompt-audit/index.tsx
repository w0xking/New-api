import { keepPreviousData, useQuery } from '@tanstack/react-query'
import {
  Bot,
  FileJson,
  MessageSquare,
  ScrollText,
  Video,
  Wrench,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SectionPageLayout } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { getCurrencyDisplay } from '@/lib/currency'
import dayjs from '@/lib/dayjs'
import { formatQuota } from '@/lib/format'
import { cn } from '@/lib/utils'

import { getPromptAudits, type PromptAuditRecord } from './api'
import { buildAuditView, formatToolArgs, type AuditView } from './parse'

function prettyJSON(raw: string): string {
  if (!raw) return ''
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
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
  { key: 'cost', label: 'Cost' },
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
  'cost',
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
  const quotaPerUnit = getCurrencyDisplay().config.quotaPerUnit || 500000
  const header = fields.map((f) => csvEscape(f)).join(',')
  const rows = records.map((r) =>
    fields
      .map((f) =>
        csvEscape(
          f === 'cost'
            ? Number(((Number(r.quota) || 0) / quotaPerUnit).toFixed(8))
            : (r as any)[f]
        )
      )
      .join(',')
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

function DetailSection({
  title,
  icon,
  extra,
  children,
  className,
}: {
  title: string
  icon?: ReactNode
  extra?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cn('bg-card flex min-w-0 flex-col rounded-lg border', className)}>
      <div className='flex min-h-9 items-center justify-between gap-2 border-b px-3 py-1.5'>
        <div className='flex min-w-0 items-center gap-1.5 text-xs font-semibold'>
          {icon}
          <span className='truncate'>{title}</span>
        </div>
        {extra ? <div className='flex shrink-0 items-center gap-1.5'>{extra}</div> : null}
      </div>
      <div className='min-w-0 flex-1 p-3'>{children}</div>
    </section>
  )
}

function EmptyHint({ text }: { text: string }) {
  return <div className='text-muted-foreground text-xs leading-relaxed'>{text}</div>
}

function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard unavailable (non-secure context or denied permission).
    }
  }

  return (
    <Button
      type='button'
      size='sm'
      variant='ghost'
      className='h-6 px-2 text-[11px]'
      disabled={!text}
      onClick={handleCopy}
    >
      {copied ? t('Copied') : t('Copy')}
    </Button>
  )
}

function CollapsibleText({
  text,
  defaultOpen = false,
  maxHeightClass = 'max-h-80',
}: {
  text: string
  defaultOpen?: boolean
  maxHeightClass?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(defaultOpen)

  return (
    <div className='min-w-0'>
      <pre
        className={cn(
          'bg-muted m-0 overflow-auto rounded-md p-3 text-xs leading-relaxed break-words whitespace-pre-wrap',
          open ? maxHeightClass : 'max-h-24 overflow-hidden'
        )}
      >
        {text}
      </pre>
      {text.length > 400 && (
        <button
          type='button'
          className='text-muted-foreground hover:text-foreground mt-1 text-[11px] underline underline-offset-2'
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('Collapse') : t('Expand')}
        </button>
      )}
    </div>
  )
}

function ToolCallsBlock({ view }: { view: AuditView }) {
  const { t } = useTranslation()

  const hasCalls = view.toolCalls.length > 0
  const hasResults = view.toolResults.length > 0

  return (
    <div className='flex min-w-0 flex-col gap-3'>
      {view.availableTools.length > 0 && (
        <div className='flex flex-wrap items-center gap-1.5 text-xs'>
          <span className='text-muted-foreground'>{t('Available tools')}:</span>
          {view.availableTools.map((name) => (
            <Badge key={name} variant='secondary' className='text-[10px] font-normal'>
              {name}
            </Badge>
          ))}
        </div>
      )}

      {hasCalls ? (
        <div className='flex flex-col gap-2'>
          {view.toolCalls.map((call, idx) => (
            <div
              key={`${call.name}:${call.id ?? call.args.slice(0, 80)}`}
              className='bg-muted/30 min-w-0 rounded-md border'
            >
              <div className='flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs'>
                <Badge variant='outline' className='text-[10px]'>
                  #{idx + 1}
                </Badge>
                <span className='font-mono font-semibold'>{call.name}</span>
                {call.id && (
                  <span
                    className='text-muted-foreground truncate font-mono text-[10px]'
                    title={call.id}
                  >
                    {call.id}
                  </span>
                )}
              </div>
              <pre className='m-0 max-h-56 overflow-auto px-3 py-2 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap'>
                {formatToolArgs(call.args) || '-'}
              </pre>
            </div>
          ))}
        </div>
      ) : (
        !hasResults && <EmptyHint text={t('No tool calls in this round')} />
      )}

      {hasResults && (
        <div className='flex flex-col gap-2'>
          <div className='text-muted-foreground text-xs font-medium'>
            {t('Tool results in request')} ({view.toolResults.length})
          </div>
          {view.toolResults.map((res, idx) => (
            <details
              key={`${res.name}:${res.content.slice(0, 80)}`}
              className='bg-muted/30 min-w-0 rounded-md border'
              open={idx === view.toolResults.length - 1}
            >
              <summary className='flex cursor-pointer flex-wrap items-center gap-2 px-3 py-1.5 text-xs'>
                <Badge variant='outline' className='text-[10px]'>
                  #{idx + 1}
                </Badge>
                <span className='font-mono font-semibold'>{res.name}</span>
                <span className='text-muted-foreground min-w-0 flex-1 truncate'>
                  {res.content.split('\n')[0]}
                </span>
              </summary>
              <pre className='m-0 max-h-56 overflow-auto border-t px-3 py-2 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap'>
                {res.content || '-'}
              </pre>
            </details>
          ))}
        </div>
      )}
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

  const auditViews = useMemo(() => {
    const map = new Map<number, AuditView>()
    for (const record of shownRecords) map.set(record.id, buildAuditView(record))
    return map
  }, [shownRecords])

  const detailView = useMemo(
    () => (detail ? buildAuditView(detail) : null),
    [detail]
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
                    type='button'
                    className='text-muted-foreground hover:text-foreground text-xs underline'
                    onClick={() => setExportFields(FIELD_OPTIONS.map((f) => f.key))}
                  >
                    {t('Select all')}
                  </button>
                  <button
                    type='button'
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
                  <th className='p-2.5 font-medium'>{t('User question')}</th>
                  <th className='p-2.5 font-medium'>{t('Model reply')}</th>
                  <th className='p-2.5 font-medium'>{t('Tool calls')}</th>
                  <th className='p-2.5 font-medium'>{t('Status')}</th>
                </tr>
              </thead>
              <tbody>
                {shownRecords.map((r) => {
                  const view = auditViews.get(r.id)
                  const toolNames = view?.toolCalls.map((c) => c.name) ?? []
                  return (
                    <tr
                      key={r.id}
                      className='cursor-pointer border-t align-top transition-colors hover:bg-muted/50'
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
                        <div>{r.prompt_tokens}/{r.completion_tokens}</div>
                        <div
                          className='text-muted-foreground text-[11px]'
                          title={`${t('Quota')} ${r.quota}`}
                        >
                          {formatQuota(r.quota)}
                        </div>
                      </td>
                      <td className='p-2.5'>
                        <div
                          className='line-clamp-2 max-w-[240px] text-xs leading-relaxed break-words'
                          title={view?.userQuestion || ''}
                        >
                          {view?.userQuestion || <span className='text-muted-foreground'>-</span>}
                        </div>
                      </td>
                      <td className='p-2.5'>
                        {playbackURL(r) ? (
                          <span className='inline-flex items-center gap-1.5'>
                            <a
                              href={playbackURL(r)}
                              target='_blank'
                              rel='noreferrer'
                              className='text-primary text-xs underline decoration-dotted underline-offset-2'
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
                          <div
                            className='line-clamp-2 max-w-[300px] text-xs leading-relaxed break-words'
                            title={view?.modelReply || ''}
                          >
                            {view?.modelReply ? (
                              view.modelReply
                            ) : (
                              <span className='text-muted-foreground'>
                                {view?.toolCalls.length ? t('No text reply') : '-'}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className='p-2.5'>
                        {toolNames.length > 0 ? (
                          <div className='flex max-w-[170px] flex-col gap-1'>
                            <Badge variant='outline' className='w-fit text-[10px] font-normal'>
                              {t('Tool calls')} ×{toolNames.length}
                            </Badge>
                            <span
                              className='text-muted-foreground truncate text-[11px]'
                              title={toolNames.join(', ')}
                            >
                              {toolNames.join(', ')}
                            </span>
                          </div>
                        ) : (
                          <span className='text-muted-foreground text-xs'>-</span>
                        )}
                      </td>
                      <td className='p-2.5'>
                        <Badge variant={r.status >= 200 && r.status < 300 ? 'default' : 'destructive'}>
                          {r.status}
                        </Badge>
                      </td>
                    </tr>
                  )
                })}
                {shownRecords.length === 0 && !query.isLoading && (
                  <tr>
                    <td colSpan={8} className='text-muted-foreground p-10 text-center'>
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

        {detail && detailView && (
          <div
            className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]'
            onClick={() => setDetail(null)}
          >
            <div
              className='bg-background flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border shadow-2xl'
              onClick={(e) => e.stopPropagation()}
            >
              <div className='flex items-center justify-between gap-3 border-b px-5 py-3.5'>
                <div className='flex min-w-0 flex-wrap items-center gap-2'>
                  <Badge variant='secondary'>#{detail.id}</Badge>
                  {detailView.toolCalls.length > 0 && !detailView.modelReply && (
                    <Badge variant='outline' className='text-[10px]'>
                      {t('Tool round')}
                    </Badge>
                  )}
                  {isTaskRecord(detail) && (
                    <Badge variant='outline' className='text-[10px]'>
                      {t('Video task')}
                    </Badge>
                  )}
                  <h2 className='truncate text-base font-semibold'>
                    {t('Log Details')} · {dayjs.unix(detail.created_at).format('YYYY-MM-DD HH:mm:ss')}
                  </h2>
                </div>
                <Button size='sm' variant='ghost' onClick={() => setDetail(null)}>
                  {t('Close')}
                </Button>
              </div>
              <div className='grid grid-cols-2 gap-x-6 gap-y-2.5 border-b px-5 py-3 sm:grid-cols-4 lg:grid-cols-6'>
                <MetaItem label={t('Username')} value={detail.username} />
                <MetaItem label={t('Token')} value={detail.token_name} />
                <MetaItem label={t('Model')} value={detail.model} />
                <MetaItem
                  label={t('Usage')}
                  value={`${detail.prompt_tokens} / ${detail.completion_tokens}`}
                  mono
                />
                <MetaItem label={t('Cost')} value={formatQuota(detail.quota)} mono />
                <MetaItem label={t('Quota')} value={String(detail.quota)} mono />
                <MetaItem label={t('IP')} value={detail.ip} mono />
                <MetaItem label={t('Status')} value={String(detail.status)} mono />
                <MetaItem label={t('Format')} value={detail.format} />
                <MetaItem label={t('Request ID')} value={detail.request_id} mono />
                {detail.task_id && <MetaItem label={t('Task ID')} value={detail.task_id} mono />}
              </div>
              <div className='min-h-0 flex-1 space-y-3 overflow-auto px-5 py-4'>
                <div className='grid gap-3 lg:grid-cols-5'>
                  <DetailSection
                    className='lg:col-span-2'
                    title={t('User question')}
                    icon={<MessageSquare className='size-3.5' />}
                    extra={<CopyButton text={detailView.userQuestion} />}
                  >
                    {detailView.userQuestion ? (
                      <div className='text-sm leading-relaxed break-words whitespace-pre-wrap'>
                        {detailView.userQuestion}
                      </div>
                    ) : (
                      <EmptyHint text={t('No user question')} />
                    )}
                  </DetailSection>
                  <DetailSection
                    className='lg:col-span-3'
                    title={t('Model reply')}
                    icon={<Bot className='size-3.5' />}
                    extra={<CopyButton text={detailView.modelReply} />}
                  >
                    {detailView.reasoning && (
                      <details className='bg-muted/40 mb-2 rounded-md border px-3 py-2'>
                        <summary className='text-muted-foreground cursor-pointer text-xs'>
                          {t('Reasoning')} ({detailView.reasoning.length})
                        </summary>
                        <pre className='m-0 mt-2 max-h-48 overflow-auto text-xs leading-relaxed break-words whitespace-pre-wrap'>
                          {detailView.reasoning}
                        </pre>
                      </details>
                    )}
                    {detailView.modelReply ? (
                      <div className='text-sm leading-relaxed break-words whitespace-pre-wrap'>
                        {detailView.modelReply}
                      </div>
                    ) : (
                      <EmptyHint
                        text={
                          detailView.toolCalls.length > 0
                            ? t('Tool round no reply hint')
                            : '-'
                        }
                      />
                    )}
                  </DetailSection>
                </div>

                <DetailSection
                  title={t('System prompt')}
                  icon={<ScrollText className='size-3.5' />}
                  extra={
                    <>
                      {detailView.systemPrompt.length > 0 && (
                        <span className='text-muted-foreground font-mono text-[11px]'>
                          {detailView.systemPrompt.length}
                        </span>
                      )}
                      <CopyButton text={detailView.systemPrompt} />
                    </>
                  }
                >
                  {detailView.systemPrompt ? (
                    <CollapsibleText
                      text={detailView.systemPrompt}
                      defaultOpen={detailView.systemPrompt.length <= 800}
                      maxHeightClass='max-h-72'
                    />
                  ) : (
                    <EmptyHint text={t('No system prompt')} />
                  )}
                </DetailSection>

                <DetailSection
                  title={t('Tool calls')}
                  icon={<Wrench className='size-3.5' />}
                  extra={
                    <Badge variant='outline' className='text-[10px]'>
                      {detailView.toolCalls.length}
                    </Badge>
                  }
                >
                  <ToolCallsBlock view={detailView} />
                </DetailSection>

                {isTaskRecord(detail) && (
                  <DetailSection
                    title={t('Video preview')}
                    icon={<Video className='size-3.5' />}
                  >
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
                  </DetailSection>
                )}

                <details className='bg-card rounded-lg border'>
                  <summary className='flex cursor-pointer items-center gap-1.5 px-3 py-2 text-xs font-semibold'>
                    <FileJson className='size-3.5' />
                    {t('Raw data')}
                  </summary>
                  <div className='border-t p-3'>
                    <Tabs defaultValue='request'>
                      <TabsList>
                        <TabsTrigger value='request'>{t('Request JSON')}</TabsTrigger>
                        <TabsTrigger value='response'>{t('Response JSON')}</TabsTrigger>
                        <TabsTrigger value='chat'>{t('Conversation')}</TabsTrigger>
                        <TabsTrigger value='reply'>{t('Reply')}</TabsTrigger>
                      </TabsList>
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
                      <TabsContent value='chat' className='mt-3'>
                        <ChatMessages raw={detail.request_json} />
                      </TabsContent>
                      <TabsContent value='reply' className='mt-3'>
                        {detail.reply_text ? (
                          <pre className='bg-muted m-0 max-h-[55vh] overflow-auto rounded-md p-3 text-xs whitespace-pre-wrap'>
                            {detail.reply_text}
                          </pre>
                        ) : (
                          <div className='bg-muted text-muted-foreground m-0 rounded-md p-3 text-xs'>
                            {detailView.toolCalls.length > 0
                              ? t('Tool round no reply hint')
                              : '-'}
                          </div>
                        )}
                      </TabsContent>
                    </Tabs>
                  </div>
                </details>
              </div>
            </div>
          </div>
        )}
      </SectionPageLayout.Content>
    </SectionPageLayout>
  )
}
