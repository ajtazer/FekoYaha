import { useCallback, useEffect, useRef, useState } from 'react'
import { wsUrl } from '@/lib/config'
import type { Message, MessageKind, Sender } from '@/lib/types'
import { toast } from 'sonner'

export type ConnectionState = 'connecting' | 'open' | 'closed'

// Our own message until the server confirms it. `failed` is why it was refused.
export type UnsentMessage = Message & { failed?: string }

interface UseRoomResult {
  status: ConnectionState
  messages: Message[]
  unsent: UnsentMessage[]
  users: Sender[]
  locked: boolean
  burnsAt?: number
  deleted: string | null
  send: (type: MessageKind, content: string, extra?: { name?: string; size?: number }) => void
  retry: (id: string) => void
  discard: (id: string) => void
}

const MAX_RENDERED = 500
const PING_EVERY = 25_000
const REPLY_WITHIN = 10_000
const CONNECT_WITHIN = 20_000

export function useRoom(keyword: string, roomKey: string, nickname: string, color: string): UseRoomResult {
  const [status, setStatus] = useState<ConnectionState>('connecting')
  const [messages, setMessages] = useState<Message[]>([])
  const [unsent, setUnsent] = useState<UnsentMessage[]>([])
  const [users, setUsers] = useState<Sender[]>([])
  const [locked, setLocked] = useState(false)
  const [burnsAt, setBurnsAt] = useState<number>()
  const [deleted, setDeleted] = useState<string | null>(null)

  // What the socket callbacks read; the state above is the copy on screen.
  const unsentRef = useRef<UnsentMessage[]>([])
  const updateUnsent = useCallback((change: (items: UnsentMessage[]) => UnsentMessage[]) => {
    unsentRef.current = change(unsentRef.current)
    setUnsent(unsentRef.current)
  }, [])

  // Sends a message if we are in the room. If not, joining sends it.
  const transmitRef = useRef<((message: UnsentMessage) => void) | null>(null)

  useEffect(() => {
    if (!keyword || !nickname) return

    let ws: WebSocket
    let over = false // we left, or the room was deleted
    let retries = 0
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let replyTimer: ReturnType<typeof setTimeout> | undefined

    const lost = () => {
      clearTimeout(replyTimer)
      transmitRef.current = null
      if (over) return
      setStatus('connecting')
      retryTimer = setTimeout(connect, Math.min(1000 * 2 ** retries, 15_000))
      retries += 1
    }

    // A phone that changed networks can look connected for minutes. If nothing
    // comes back, don't wait for the socket to notice.
    const expectReply = (within = REPLY_WITHIN) => {
      clearTimeout(replyTimer)
      replyTimer = setTimeout(() => {
        ws.onmessage = ws.onclose = null
        ws.close()
        lost()
      }, within)
    }

    const connect = () => {
      clearTimeout(retryTimer)
      retryTimer = undefined
      ws = new WebSocket(wsUrl(
        `/api/room/${keyword}/ws?nickname=${encodeURIComponent(nickname)}&color=${encodeURIComponent(color)}&key=${roomKey}`,
      ))
      ws.onmessage = onMessage
      ws.onclose = lost
      expectReply(CONNECT_WITHIN)
    }

    const onMessage = (event: MessageEvent) => {
      clearTimeout(replyTimer)
      let data: { type: string; payload?: unknown }
      try {
        data = JSON.parse(event.data)
      } catch {
        return
      }
      switch (data.type) {
        // The first one means we are in.
        case 'history': {
          const history = (data.payload as { messages: Message[] }).messages ?? []
          setMessages(history.slice(-MAX_RENDERED))
          setStatus('open')
          retries = 0
          transmitRef.current = ({ id, type, content, name, size }) => {
            ws.send(JSON.stringify({ type: 'message', payload: { id, type, content, name, size } }))
            expectReply()
          }
          // Some may have arrived just before the connection dropped. The server
          // ignores an ID it already has, so sending the rest again is safe.
          const arrived = new Set(history.map((m) => m.id))
          updateUnsent((items) => items.filter((m) => !arrived.has(m.id)))
          unsentRef.current.filter((m) => !m.failed).forEach(transmitRef.current)
          break
        }
        case 'message': {
          const msg = data.payload as Message
          updateUnsent((items) => items.filter((m) => m.id !== msg.id))
          setMessages((prev) => {
            if (prev.some((m) => m.id === msg.id)) return prev
            const next = [...prev, msg]
            return next.length > MAX_RENDERED ? next.slice(-MAX_RENDERED) : next
          })
          break
        }
        case 'users': {
          const payload = data.payload as { users: Sender[]; count: number }
          setUsers(payload.users ?? [])
          break
        }
        case 'room-status': {
          const payload = data.payload as { isLocked: boolean; burnsAt?: number }
          setLocked(Boolean(payload.isLocked))
          setBurnsAt(payload.burnsAt)
          break
        }
        case 'error': {
          const { message = '', id } = data.payload as { message?: string; id?: string }
          // Private: it was deleted while we were away, and someone made a new one.
          if (/deleted|private/i.test(message)) {
            over = true
            setDeleted(message)
          } else if (unsentRef.current.some((m) => m.id === id)) {
            updateUnsent((items) => items.map((m) => (m.id === id ? { ...m, failed: message } : m)))
          } else if (message) {
            toast.error(message, { id: message })
          }
          break
        }
      }
    }

    const check = (within?: number) => {
      if (!transmitRef.current) return
      ws.send(JSON.stringify({ type: 'ping' }))
      expectReply(within)
    }
    // Back online or back on this tab: find out quickly, or stop waiting to retry.
    const wake = () => {
      if (document.visibilityState !== 'visible') return
      if (retryTimer) connect()
      else check(4000)
    }

    setStatus('connecting')
    connect()
    const pingTimer = setInterval(check, PING_EVERY)
    window.addEventListener('online', wake)
    document.addEventListener('visibilitychange', wake)

    return () => {
      over = true
      transmitRef.current = null
      clearInterval(pingTimer)
      clearTimeout(retryTimer)
      clearTimeout(replyTimer)
      window.removeEventListener('online', wake)
      document.removeEventListener('visibilitychange', wake)
      ws.onmessage = ws.onclose = null
      ws.close()
    }
  }, [keyword, roomKey, nickname, color, updateUnsent])

  const send = useCallback<UseRoomResult['send']>((type, content, extra) => {
    const message = { id: crypto.randomUUID(), type, content, sender: { nickname, color }, timestamp: Date.now(), ...extra }
    updateUnsent((items) => [...items, message])
    transmitRef.current?.(message)
  }, [nickname, color, updateUnsent])

  const retry = useCallback((id: string) => {
    updateUnsent((items) => items.map((m) => (m.id === id ? { ...m, failed: undefined } : m)))
    const message = unsentRef.current.find((m) => m.id === id)
    if (message) transmitRef.current?.(message)
  }, [updateUnsent])

  const discard = useCallback((id: string) => {
    updateUnsent((items) => items.filter((m) => m.id !== id))
  }, [updateUnsent])

  return { status, messages, unsent, users, locked, burnsAt, deleted, send, retry, discard }
}
