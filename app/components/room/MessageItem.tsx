import type { MouseEvent, ReactNode } from 'react'
import { Clock, Copy, Download, FileText, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Face } from '@/components/room/People'
import { apiUrl } from '@/lib/config'
import { displayName, FILE_LIFETIME_MS, formatFileSize, isFileUrl, safeColor } from '@/lib/files'
import { cn } from '@/lib/utils'
import type { Message } from '@/lib/types'

const FILE_EMOJI: Record<string, string> = {
  pdf: '📄', zip: '🗜️', '7z': '🗜️', rar: '🗜️', tar: '🗜️', gz: '🗜️',
  doc: '📝', docx: '📝', odt: '📝', rtf: '📝', txt: '📝', md: '📝', epub: '📝',
  xls: '📊', xlsx: '📊', ods: '📊', csv: '📊', json: '📊',
  ppt: '📽️', pptx: '📽️', odp: '📽️', svg: '🖼️', heic: '🖼️', avi: '🎞️', mkv: '🎞️',
}

function emojiFor(name: string, kind: string) {
  if (kind === 'audio') return '🎵'
  const ext = (name.split('.').pop() || '').toLowerCase()
  return FILE_EMOJI[ext] ?? '📁'
}

function formatTime(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

// Only http and https: a "javascript:" link would run in the reader's page.
// A closing bracket only counts when it was opened inside the link, and the
// last part keeps the punctuation that ends a sentence out of it.
const LINK_RE = /https?:\/\/(?:[^\s<>"()]|\([^\s<>"()]*\))*(?:[^\s<>"().,:;!?'\]}]|\([^\s<>"()]*\))/gi

function withLinks(text: string): ReactNode[] {
  const parts: ReactNode[] = []
  let end = 0
  for (const { 0: url, index } of text.matchAll(LINK_RE)) {
    parts.push(
      text.slice(end, index),
      <a key={index} href={url} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">
        {url}
      </a>,
    )
    end = index + url.length
  }
  return [...parts, text.slice(end)]
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success('Copied!', { id: 'copied' })
  } catch {
    toast.error('Could not copy that')
  }
}

function FileBody({ msg, own, onImage }: { msg: Message; own: boolean; onImage: (url: string) => void }) {
  const url = apiUrl(msg.content)
  const name = displayName(msg.content, msg.name)

  if (Date.now() - msg.timestamp > FILE_LIFETIME_MS) {
    return <p className="px-1.5 py-0.5 text-muted-foreground">{name} has expired. Files are kept for 7 days.</p>
  }
  if (msg.type === 'image') {
    return (
      <button
        type="button"
        onClick={() => onImage(url)}
        className="block overflow-hidden rounded-lg ring-1 ring-border transition hover:opacity-95"
      >
        <img src={url} alt={name} loading="lazy" className="max-h-80 w-auto max-w-full object-contain" />
      </button>
    )
  }
  if (msg.type === 'video') {
    return <video src={url} controls playsInline preload="metadata" className="max-h-80 w-full rounded-lg bg-black/40" />
  }
  if (msg.type === 'audio') {
    return (
      <div className="flex flex-col gap-2">
        <span className="truncate text-xs text-muted-foreground">🎵 {name}</span>
        <audio src={url} controls preload="metadata" className="w-full max-w-xs" />
      </div>
    )
  }
  // pdf and every other file type
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener"
      className={cn(
        'flex items-center gap-3 rounded-lg border border-border/80 bg-background/40 px-3 py-2.5 transition hover:border-primary/60',
        own && 'bg-background/20',
      )}
    >
      <span className="text-2xl">{emojiFor(name, msg.type)}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{name}</span>
        <span className="block text-xs text-muted-foreground">
          {msg.size ? formatFileSize(msg.size) + ' · ' : ''}
          {msg.type === 'pdf' ? 'Click to open PDF' : 'Download'}
        </span>
      </span>
      {msg.type === 'pdf' ? <FileText className="size-4 shrink-0 text-muted-foreground" /> : <Download className="size-4 shrink-0 text-muted-foreground" />}
    </a>
  )
}

export function MessageItem({
  msg,
  own,
  grouped,
  onImage,
  onDelete,
  newest,
  unsent,
}: {
  msg: Message
  own: boolean
  grouped: boolean
  onImage: (url: string) => void
  onDelete?: () => void
  // Of the ones you can delete
  newest: boolean
  // Set until the server has confirmed the message.
  unsent?: { failed?: string; onRetry: () => void; onDiscard: () => void }
}) {
  if (msg.type === 'system') {
    return (
      <div className="my-1 flex justify-center">
        <span className="rounded-full bg-muted/60 px-3 py-1 text-xs text-muted-foreground">{msg.content}</span>
      </div>
    )
  }

  const color = safeColor(msg.sender.color)
  const isFile = msg.type !== 'text' && isFileUrl(msg.content)

  const onTap = (e: MouseEvent) => {
    if ((e.target as Element).closest('a') || window.getSelection()?.toString()) return
    void copyText(msg.content)
  }

  return (
    <div className={cn('flex gap-2.5', own ? 'flex-row-reverse' : 'flex-row', grouped ? 'mt-0.5' : 'mt-3')}>
      <div className="w-8 shrink-0">{!grouped && <Face sender={msg.sender} />}</div>
      {/* Your own leave room for the button beside them, also on a phone */}
      <div className={cn('flex min-w-0 max-w-[82%] flex-col', own ? 'items-end max-sm:max-w-[calc(100%-4.5rem)]' : 'items-start')}>
        {!grouped && (
          <div className={cn('mb-1 flex items-baseline gap-2', own && 'flex-row-reverse')}>
            <span className="text-sm font-semibold" style={{ color }}>
              {msg.sender.nickname}
            </span>
            <span className="text-[11px] text-muted-foreground">{formatTime(msg.timestamp)}</span>
          </div>
        )}
        <div className="group relative max-w-full">
          <div
            className={cn(
              'rounded-2xl px-3 py-2 text-sm leading-relaxed break-words',
              isFile && 'p-1.5',
              own
                ? 'rounded-tr-sm bg-primary/20 ring-1 ring-primary/25'
                : 'glass rounded-tl-sm',
              unsent && 'opacity-60',
            )}
          >
            {isFile ? (
              <FileBody msg={msg} own={own} onImage={onImage} />
            ) : (
              <p className="cursor-pointer whitespace-pre-wrap" onClick={onTap}>{withLinks(msg.content)}</p>
            )}
          </div>
          {/* Beside the bubble, so nothing moves when it comes and goes */}
          <span className={cn('absolute top-1/2 flex -translate-y-1/2 items-center', own ? 'right-full sm:mr-1' : 'left-full ml-1')}>
            {unsent && !unsent.failed && (
              <Clock className="mr-1 size-3.5 animate-rise text-muted-foreground" style={{ animationDelay: '1s' }} role="img" aria-label="Sending" />
            )}
            {onDelete && (
              // A Tab stop only on the newest, or hundreds would come before the message box.
              <button
                type="button"
                tabIndex={newest ? 0 : -1}
                onClick={onDelete}
                aria-label="Delete for everyone"
                title="Delete for everyone"
                className="rounded-md p-1.5 text-muted-foreground opacity-0 transition hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-50"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
            {!unsent && !isFile && (
              // No room for it on a phone, where you tap the message instead.
              <button
                type="button"
                tabIndex={-1}
                onClick={() => void copyText(msg.content)}
                aria-label="Copy message"
                className="hidden rounded-md p-1.5 text-muted-foreground opacity-0 transition hover:text-foreground group-hover:opacity-100 sm:block"
              >
                <Copy className="size-3.5" />
              </button>
            )}
          </span>
        </div>
        {unsent?.failed && (
          <p role="alert" className="mt-1 text-right text-xs text-red-400">
            {unsent.failed}{' '}
            <button type="button" onClick={unsent.onRetry} className="font-semibold underline">Try again</button>
            {' · '}
            <button type="button" onClick={unsent.onDiscard} className="font-semibold underline">Remove</button>
          </p>
        )}
      </div>
    </div>
  )
}
