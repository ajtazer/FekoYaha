import { apiUrl } from './config'
import type { AdminRoom, AdminRoomInfo, RoomInfo, UploadResult } from './types'

async function asJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message = (data as { error?: string }).error || `Request failed (${res.status})`
    throw new Error(message)
  }
  return data as T
}

// Private rooms have a key, which the server gives you for the right PIN.
const keyHeader = (roomKey: string): Record<string, string> => (roomKey ? { 'X-Room-Key': roomKey } : {})

export async function getRoomInfo(keyword: string, roomKey: string): Promise<RoomInfo> {
  return asJson<RoomInfo>(await fetch(apiUrl(`/api/room/${keyword}/info`), { headers: keyHeader(roomKey) }))
}

const postJson = (path: string, body: object) =>
  fetch(apiUrl(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

// Creates the room (the original "Create Room" step) and returns its key if it has
// a PIN. A 409 means someone else created it a moment ago. That is fine, unless
// this one was going to burn or be private.
export async function createRoom(keyword: string, burnAfterHours?: number, pin?: string): Promise<string | undefined> {
  const res = await postJson(`/api/room/${keyword}/create`, { burnAfterHours, pin })
  if (res.status === 409 && !burnAfterHours && !pin) return
  return (await asJson<{ key?: string }>(res)).key
}

export async function enterPin(keyword: string, pin: string): Promise<string> {
  return (await asJson<{ key: string }>(await postJson(`/api/room/${keyword}/pin`, { pin }))).key
}

// Two-step upload with progress. Step 1 pre-checks; step 2 sends the file as the
// request body and returns the stored URL, server-chosen name, size and kind.
export function uploadFile(
  keyword: string,
  roomKey: string,
  file: File,
  onProgress?: (percent: number) => void,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    fetch(apiUrl(`/api/room/${keyword}/upload`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...keyHeader(roomKey) },
      body: JSON.stringify({ filename: file.name, contentType: file.type || 'application/octet-stream', size: file.size }),
    })
      .then((res) => asJson<{ uploadUrl: string }>(res))
      .then(({ uploadUrl }) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', apiUrl(uploadUrl))
        // Headers can't hold every character a file name can
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name))
        if (roomKey) xhr.setRequestHeader('X-Room-Key', roomKey)
        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100))
        })
        xhr.addEventListener('load', () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText) as UploadResult)
            } catch {
              reject(new Error('Upload succeeded but the response was unreadable'))
            }
          } else {
            let message = 'Upload failed'
            try { message = JSON.parse(xhr.responseText).error || message } catch { /* keep default */ }
            reject(new Error(message))
          }
        })
        xhr.addEventListener('error', () => reject(new Error('Network error during upload')))
        xhr.addEventListener('abort', () => reject(new Error('Upload cancelled')))
        xhr.send(file)
      })
      .catch(reject)
  })
}

// --- Admin ---
function adminHeaders(token: string) {
  return { Authorization: token }
}

export async function adminVerify(token: string): Promise<boolean> {
  const res = await fetch(apiUrl('/api/admin/rooms'), { headers: adminHeaders(token) })
  if (res.status === 401) return false
  await asJson(res) // anything else, like too many tries, isn't about the password
  return true
}

export async function adminListRooms(token: string): Promise<AdminRoom[]> {
  const data = await asJson<{ rooms: AdminRoom[] }>(
    await fetch(apiUrl('/api/admin/rooms'), { headers: adminHeaders(token) }),
  )
  return data.rooms ?? []
}

export async function adminRoomInfo(token: string, keyword: string): Promise<AdminRoomInfo> {
  return asJson<AdminRoomInfo>(
    await fetch(apiUrl(`/api/admin/room/${keyword}/info`), { headers: adminHeaders(token) }),
  )
}

// "lock" toggles the room between read-only and open.
export async function adminAction(
  token: string,
  keyword: string,
  action: 'lock' | 'clear' | 'delete',
): Promise<void> {
  const res = await fetch(apiUrl(`/api/admin/room/${keyword}/${action}`), {
    method: 'POST',
    headers: adminHeaders(token),
  })
  if (!res.ok) throw new Error(`Action "${action}" failed (${res.status})`)
}
