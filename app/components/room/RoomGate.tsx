import { useActionState, useState, type FormEvent } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PALETTE } from '@/lib/files'
import { cn } from '@/lib/utils'

export type GateState =
  | { step: 'checking' }
  | { step: 'create' }
  | { step: 'pin' }
  | { step: 'join' }
  | { step: 'creating' }
  | { step: 'error'; message: string }
  | { step: 'nickname' }
  | { step: 'joined' }

// The original FekoYaha room prompts, word for word. Only the PIN one is new.
const COPY = {
  checking: { icon: '🔍', title: 'Checking room...', text: 'Please wait while we check if this room exists.' },
  create: { icon: '✨', title: 'Create Room', text: 'This room does not exist yet. Would you like to create it?' },
  pin: { icon: '🔒', title: 'Private Room', text: 'Enter the PIN to join.' },
  join: { icon: '👋', title: 'Join Room', text: 'This room exists. Click below to join.' },
  creating: { icon: '⏳', title: 'Creating...', text: 'Setting up your room...' },
  error: { icon: '❌', title: 'Error', text: '' },
  nickname: { icon: '👤', title: 'Choose a Nickname', text: 'This will be shown with your messages.' },
} as const

const BURN_AFTER = [
  { hours: 0, label: 'Never' },
  { hours: 1, label: '1 hour' },
  { hours: 24, label: '1 day' },
  { hours: 7 * 24, label: '7 days' },
]

// Phones like to start with a capital letter, and then the PIN is a different one.
const PIN_FIELD = { name: 'pin', minLength: 6, maxLength: 32, autoComplete: 'off', autoCapitalize: 'none', spellCheck: false }

export function RoomGate({
  gate,
  defaultNickname,
  defaultColor,
  onCreate,
  onPin,
  onJoin,
  onNickname,
  onCancel,
  onCloseAutoFocus,
}: {
  gate: GateState
  defaultNickname: string
  defaultColor: string
  onCreate: (burnAfterHours?: number, pin?: string) => void
  // Throws if the PIN is wrong
  onPin: (pin: string) => Promise<void>
  onJoin: () => void
  onNickname: (nickname: string, color: string) => void
  // Only when changing the nickname later: the dialog can then be closed.
  onCancel?: () => void
  onCloseAutoFocus: (e: Event) => void
}) {
  const [nickname, setNickname] = useState(defaultNickname)
  const [color, setColor] = useState(
    PALETTE.includes(defaultColor) ? defaultColor : PALETTE[Math.floor(Math.random() * PALETTE.length)],
  )

  const create = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    onCreate(Number(form.get('burn')) || undefined, String(form.get('pin')).trim() || undefined)
  }

  const [pinError, tryPin, checkingPin] = useActionState(async (_: string, form: FormData) => {
    try {
      await onPin(String(form.get('pin')).trim())
      return ''
    } catch (err) {
      return err instanceof Error ? err.message : 'Wrong PIN'
    }
  }, '')

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const name = nickname.trim().slice(0, 20)
    if (name) onNickname(name, color)
  }

  const open = gate.step !== 'joined'
  const copy = COPY[gate.step === 'joined' ? 'nickname' : gate.step]

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel?.() }}>
      <DialogContent showCloseButton={Boolean(onCancel)} onCloseAutoFocus={onCloseAutoFocus} className="glass border-border/60 sm:max-w-sm">
        <DialogHeader className="items-center text-center sm:text-center">
          <span className="mb-1 text-5xl leading-none" aria-hidden>{copy.icon}</span>
          <DialogTitle className="text-xl">{copy.title}</DialogTitle>
          <DialogDescription>{gate.step === 'error' ? gate.message : copy.text}</DialogDescription>
        </DialogHeader>

        {gate.step === 'create' && (
          <form onSubmit={create} className="grid gap-4">
            <fieldset>
              <legend className="mb-2 w-full text-center text-sm">🔥 Burn everything in it after</legend>
              <div className="flex justify-center gap-1.5">
                {BURN_AFTER.map(({ hours, label }) => (
                  <label
                    key={label}
                    className="cursor-pointer rounded-full border px-3 py-1.5 text-sm text-muted-foreground transition hover:text-foreground has-checked:border-primary has-checked:text-primary has-focus-visible:ring-2 has-focus-visible:ring-ring"
                  >
                    <input type="radio" name="burn" value={hours} defaultChecked={!hours} className="sr-only" />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="grid gap-2 text-center text-sm">
              🔒 PIN to get in
              <Input {...PIN_FIELD} placeholder="Optional, at least 6 characters" className="text-center" />
            </label>
            <Button type="submit" className="w-full rounded-xl font-semibold" size="lg">Create Room</Button>
          </form>
        )}
        {gate.step === 'pin' && (
          <form action={tryPin} className="grid gap-4">
            <Input {...PIN_FIELD} autoFocus required aria-label="PIN" className="h-11 text-center text-base" />
            {pinError && <p role="alert" className="text-center text-sm text-destructive">{pinError}</p>}
            <Button type="submit" className="w-full rounded-xl font-semibold" size="lg" disabled={checkingPin}>Join Room</Button>
          </form>
        )}
        {gate.step === 'join' && (
          <Button className="w-full rounded-xl font-semibold" size="lg" onClick={onJoin}>Join Room</Button>
        )}
        {gate.step === 'error' && (
          <Button className="w-full rounded-xl font-semibold" size="lg" onClick={() => window.location.reload()}>
            Refresh
          </Button>
        )}

        {gate.step === 'nickname' && (
          <form onSubmit={submit} className="space-y-4">
            <Input
              autoFocus
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="Enter your nickname"
              maxLength={20}
              autoComplete="off"
              className="h-11 text-center text-base"
            />
            <div className="flex flex-wrap justify-center gap-2">
              {PALETTE.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  aria-label={`Colour ${c}`}
                  className={cn(
                    'size-7 rounded-full transition hover:scale-110',
                    color === c && 'ring-2 ring-offset-2 ring-offset-background',
                  )}
                  style={{ background: c, boxShadow: color === c ? `0 0 0 2px ${c}` : undefined }}
                />
              ))}
            </div>
            <Button type="submit" className="w-full rounded-xl font-semibold" size="lg" disabled={!nickname.trim()}>
              {onCancel ? 'Save' : 'Join Room'}
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
