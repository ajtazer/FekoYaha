import { Navigate, Route, Routes, useParams } from 'react-router-dom'
import { Starfield } from '@/components/Starfield'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { normalizeKeyword } from '@/lib/config'
import { Home } from '@/pages/Home'
import { Room } from '@/pages/Room'
import { Admin } from '@/pages/Admin'

function RoomRoute() {
  const { keyword = '' } = useParams()
  // The home page cleans up what you type the same way.
  const room = normalizeKeyword(keyword)
  if (room !== keyword) return <Navigate to={'/' + room} replace />
  return <Room key={room} keyword={room} />
}

export function App() {
  return (
    <TooltipProvider delayDuration={200}>
      <Starfield />
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/admin" element={<Admin />} />
        <Route path="/:keyword" element={<RoomRoute />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <Toaster position="top-center" richColors />
    </TooltipProvider>
  )
}
