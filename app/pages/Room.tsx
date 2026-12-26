import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowLeft, Check, Copy, Lock, QrCode, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Composer } from '@/components/room/Composer'
import { MessageItem } from '@/components/room/MessageItem'
import { People } from '@/components/room/People'
import { RoomGate, type GateState } from '@/components/room/RoomGate'
import { Wordmark } from '@/components/Logo'
import { createRoom, enterPin, getRoomInfo } from '@/lib/api'
import { useRoom, type UnsentMessage } from '@/hooks/useRoom'
import { useLocalStorage } from '@/hooks/useLocalStorage'
import { PALETTE, safeColor } from '@/lib/files'
import type { Message } from '@/lib/types'
import { cn } from '@/lib/utils'

function BurnCountdown({ burnsAt }: { burnsAt: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const seconds = Math.max(0, Math.ceil((burnsAt - now) / 1000))
  const [days, hours, minutes] = [seconds / 86_400, (seconds / 3600) % 24, (seconds / 60) % 60].map(Math.floor)
  return (
    <span
      title={`Everything in this room is deleted on ${new Date(burnsAt).toLocaleString()}`}
      className="shrink-0 rounded-full bg-orange-500/15 px-2 py-0.5 text-xs tabular-nums text-orange-300"
    >
      🔥 {days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m` : `${seconds}s`}
    </span>
  )
}

export function Room({ keyword }: { keyword: string }) {
  const navigate = useNavigate()
  const [savedNick, setSavedNick] = useLocalStorage('fekoyaha_nickname')
  const [savedColor, setSavedColor] = useLocalStorage('fekoyaha_color')
  const [roomKey, setRoomKey] = useLocalStorage('fekoyaha_key_' + keyword)
  const [gate, setGate] = useState<GateState>({ step: 'checking' })
  const [renaming, setRenaming] = useState(false)
  const [copied, setCopied] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [droppedFile, setDroppedFile] = useState<File | null>(null)
  const [lightbox, setLightbox] = useState<string | null>(null)
  const [showNew, setShowNew] = useState(false)

  // Same flow as the original site: check the room, then offer to create or join it.
  useEffect(() => {
    let active = true
    setGate({ step: 'checking' })
    getRoomInfo(keyword, roomKey)
      .then((info) => { if (active) setGate({ step: !info.exists ? 'create' : info.mayEnter === false ? 'pin' : 'join' }) })
      .catch((err) => {
        if (active) setGate({ step: 'error', message: 'Failed to connect to backend: ' + (err instanceof Error ? err.message : String(err)) })
      })
    return () => { active = false }
    // Getting the key is part of joining, and must not start it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyword])

  // After create/join, a returning visitor goes straight in; a new one picks a nickname.
  const enter = () => setGate({ step: savedNick.trim() ? 'joined' : 'nickname' })

  const onCreate = async (burnAfterHours?: number, pin?: string) => {
    setGate({ step: 'creating' })
    try {
      const key = await createRoom(keyword, burnAfterHours, pin)
      if (key) setRoomKey(key)
      enter()
    } catch (err) {
      setGate({ step: 'error', message: err instanceof Error ? err.message : 'Failed to create room' })
    }
  }

  const onPin = async (pin: string) => {
    setRoomKey(await enterPin(keyword, pin))
    enter()
  }

  const onNickname = (name: string, c: string) => {
    setSavedNick(name)
    setSavedColor(c)
    setGate({ step: 'joined' })
    setRenaming(false)
  }

  // Closing the image viewer or the nickname box puts the keyboard back where it was.
  const openerRef = useRef<Element | null>(null)
  const openImage = (url: string) => {
    openerRef.current = document.activeElement
    setLightbox(url)
  }
  const rename = () => {
    openerRef.current = document.activeElement
    setRenaming(true)
  }
  const focusOpener = (e: Event) => {
    e.preventDefault()
    if (openerRef.current instanceof HTMLElement) openerRef.current.focus()
  }

  const joined = gate.step === 'joined'
  const nickname = joined ? savedNick.trim() : ''
  const color = safeColor(savedColor, PALETTE[0])
  const { status, messages, unsent, users, you, locked, burnsAt, deleted, send, retry, discard, remove } = useRoom(keyword, roomKey, nickname, color)
  const canPost = joined && !locked

  useEffect(() => {
    if (deleted) {
      toast.error(deleted)
      const t = setTimeout(() => navigate('/'), 1800)
      return () => clearTimeout(t)
    }
  }, [deleted, navigate])

  const scrollRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const atBottomRef = useRef(true)
  const countRef = useRef(0)
  useLayoutEffect(() => {
    const el = scrollRef.current
    const count = messages.length + unsent.length
    if (el) {
      if (atBottomRef.current) el.scrollTop = el.scrollHeight
      else if (count > countRef.current) setShowNew(true)
    }
    countRef.current = count
  }, [messages, unsent])

  // Pictures only get their height once they load, and a phone's keyboard takes
  // space away. Either would leave the newest message out of view.
  useEffect(() => {
    const el = scrollRef.current!
    const observer = new ResizeObserver(() => { if (atBottomRef.current) el.scrollTop = el.scrollHeight })
    observer.observe(el)
    observer.observe(listRef.current!)
    return () => observer.disconnect()
  }, [])

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120
    if (atBottomRef.current) setShowNew(false)
  }

  const scrollToBottom = () => {
    const el = scrollRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    setShowNew(false)
  }

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href)
    } catch {
      /* ignore */
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDropping(false)
    const file = e.dataTransfer.files?.[0]
    if (file && canPost) setDroppedFile(file)
  }

  const rows = useMemo(() => {
    const all: UnsentMessage[] = [...messages, ...unsent]
    return all.map((m, i) => {
      const prev = all[i - 1]
      const grouped =
        !!prev &&
        prev.type !== 'system' &&
        m.type !== 'system' &&
        prev.sender.nickname === m.sender.nickname &&
        prev.sender.id === m.sender.id &&
        m.timestamp - prev.timestamp < 60_000
      const isUnsent = i >= messages.length
      // Messages from before senders had an ID only have the nickname to go by.
      const own = m.type !== 'system' && (isUnsent || (m.sender.id ? m.sender.id === you : m.sender.nickname === nickname))
      return { m, grouped, own, isUnsent }
    })
  }, [messages, unsent, nickname, you])

  const canDelete = (m: Message) => Boolean(you) && m.sender.id === you && status === 'open' && !locked
  const newest = messages.filter(canDelete).at(-1)
  const onDelete = (id: string) => { if (window.confirm('Delete this message for everyone?')) remove(id) }

  return (
    <div className="mx-auto flex h-[100dvh] w-full max-w-3xl flex-col px-3 sm:px-4">
      {/* Header */}
      <header className="flex items-center gap-2 py-3 sm:gap-3">
        <Button asChild variant="ghost" size="icon" className="size-9 shrink-0 rounded-xl">
          <Link to="/" aria-label="Back to home" title="Back to home"><ArrowLeft className="size-5" /></Link>
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="text-xl leading-none" aria-hidden>📡</span>
          <h1 className="truncate text-lg font-bold">{keyword}</h1>
          {locked && (
            <span title="read-only" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-400">
              <Lock className="size-3" /> <span className="max-sm:sr-only">read-only</span>
            </span>
          )}
          {burnsAt && <BurnCountdown burnsAt={burnsAt} />}
        </div>
        <Button variant="outline" size="sm" className="shrink-0 rounded-xl" onClick={copyLink} title="Copy room link">
          {copied ? <Check className="size-4 text-emerald-400" /> : <Copy className="size-4" />}
          <span className="max-[400px]:hidden">{copied ? 'Copied!' : 'Copy Link'}</span>
        </Button>
        <People users={users} you={you}>
          <button
            type="button"
            disabled={!joined}
            title="Who is here, and a QR code to join"
            className="flex shrink-0 items-center gap-1.5 rounded-full bg-muted/40 px-3 py-1.5 text-xs transition enabled:hover:bg-muted"
          >
            <span className={cn('size-2 rounded-full', status === 'open' ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse')} />
            {joined && status !== 'open' ? 'Connecting…' : <span>{users.length}<span className="max-[400px]:sr-only"> online</span></span>}
            <QrCode className="size-3.5 text-muted-foreground max-[400px]:hidden" />
          </button>
        </People>
      </header>

      {/* Messages */}
      <div
        className="relative flex-1 overflow-hidden rounded-2xl"
        onDragOver={(e) => { e.preventDefault(); if (canPost) setDropping(true) }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false) }}
        onDrop={onDrop}
      >
        <div ref={scrollRef} onScroll={onScroll} role="log" aria-label="Messages" className="h-full overflow-y-auto px-1 py-2">
          <div ref={listRef} className={cn(rows.length === 0 && 'h-full')}>
            {rows.length === 0 ? (
              <div className="grid h-full place-items-center text-center">
                {joined && (
                  <div className="animate-rise">
                    <Wordmark className="text-2xl opacity-80" />
                    <p className="mt-2 max-w-xs text-sm text-muted-foreground">
                      No messages yet. Say hi or throw the first file into <span className="text-primary">{keyword}</span>.
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <>
                {rows.map(({ m, grouped, own, isUnsent }) => (
                  <MessageItem
                    key={m.id}
                    msg={m}
                    own={own}
                    grouped={grouped}
                    onImage={openImage}
                    onDelete={!isUnsent && canDelete(m) ? () => onDelete(m.id) : undefined}
                    newest={m === newest}
                    unsent={isUnsent ? { failed: m.failed, onRetry: () => retry(m.id), onDiscard: () => discard(m.id) } : undefined}
                  />
                ))}
                <div className="h-1" />
              </>
            )}
          </div>
        </div>
        {showNew && (
          <button
            onClick={scrollToBottom}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground shadow-lg animate-rise"
          >
            ↓ New messages
          </button>
        )}
        {dropping && (
          <div className="absolute inset-0 grid place-items-center rounded-2xl border-2 border-dashed border-primary/60 bg-background/70 backdrop-blur-sm">
            <p className="text-sm font-medium text-primary">Drop to share</p>
          </div>
        )}
      </div>

      {/* Composer (shown once you are in the room, as before) */}
      {joined && (
        <div className="py-3">
          <Composer
            keyword={keyword}
            roomKey={roomKey}
            nickname={nickname}
            color={color}
            disabled={locked}
            externalFile={droppedFile}
            onSend={send}
            onRename={rename}
          />
        </div>
      )}

      <RoomGate
        gate={renaming ? { step: 'nickname' } : gate}
        defaultNickname={savedNick}
        defaultColor={savedColor}
        onCreate={onCreate}
        onPin={onPin}
        onJoin={enter}
        onNickname={onNickname}
        onCancel={renaming ? () => setRenaming(false) : undefined}
        onCloseAutoFocus={focusOpener}
      />

      <Dialog open={lightbox !== null} onOpenChange={(open) => { if (!open) setLightbox(null) }}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          onClick={() => setLightbox(null)}
          onCloseAutoFocus={focusOpener}
          className="top-0 left-0 h-full max-w-none translate-x-0 translate-y-0 place-items-center rounded-none border-0 bg-background/90 p-4 backdrop-blur-sm sm:max-w-none"
        >
          <DialogTitle className="sr-only">Enlarged image</DialogTitle>
          <DialogClose className="absolute right-4 top-4 rounded-full bg-muted/60 p-2 text-foreground" aria-label="Close">
            <X className="size-5" />
          </DialogClose>
          {lightbox && <img src={lightbox} alt="Enlarged image" className="max-h-[90vh] max-w-full rounded-lg object-contain" />}
        </DialogContent>
      </Dialog>
    </div>
  )
}
