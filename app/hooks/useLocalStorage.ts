import { useCallback, useState } from 'react'

// localStorage-backed state that never throws (private mode, blocked storage).
// With 'sessionStorage' the value is gone once the tab is closed.
export function useLocalStorage(
  key: string,
  initial = '',
  storage: 'localStorage' | 'sessionStorage' = 'localStorage',
): [string, (v: string) => void] {
  const [value, setValue] = useState<string>(() => {
    try {
      return window[storage].getItem(key) ?? initial
    } catch {
      return initial
    }
  })

  const set = useCallback(
    (v: string) => {
      setValue(v)
      try {
        window[storage].setItem(key, v)
      } catch {
        /* ignore */
      }
    },
    [key, storage],
  )

  return [value, set]
}
