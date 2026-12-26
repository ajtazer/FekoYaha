import type { ReactNode } from 'react'
import { renderSVG } from 'uqr'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { animalFor, safeColor } from '@/lib/files'
import type { Sender } from '@/lib/types'

export function Face({ sender: { id, nickname, color } }: { sender: Sender }) {
  const animal = id && animalFor(id)
  return (
    <span
      className="grid size-8 shrink-0 place-items-center rounded-full text-sm font-semibold text-background"
      style={{ background: safeColor(color) }}
    >
      {animal ? <span className="text-lg leading-none">{animal}</span> : nickname.charAt(0).toUpperCase() || '?'}
    </span>
  )
}

// Apart from People, so it is only drawn when someone looks.
function RoomCode() {
  const svg = renderSVG(window.location.href, { border: 2 })
  return (
    <p className="grid justify-items-center gap-2 text-sm text-muted-foreground">
      <img src={'data:image/svg+xml,' + encodeURIComponent(svg)} alt="QR code of this room's link" className="size-40 rounded-lg" />
      Scan to join this room
    </p>
  )
}

// The "3 online" button: who that is, and a way for more to join.
export function People({ users, you, children }: { users: Sender[]; you?: string; children: ReactNode }) {
  return (
    <Dialog>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent aria-describedby={undefined} className="border-border/60 bg-card sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{users.length} online</DialogTitle>
        </DialogHeader>
        <ul className="grid max-h-[40dvh] gap-2 overflow-y-auto">
          {users.map((user, i) => (
            <li key={i} className="flex min-w-0 items-center gap-2.5 text-sm">
              <Face sender={user} />
              <span className="truncate">{user.nickname}</span>
              {user.id === you && <span className="text-muted-foreground">(you)</span>}
            </li>
          ))}
        </ul>
        <RoomCode />
      </DialogContent>
    </Dialog>
  )
}
