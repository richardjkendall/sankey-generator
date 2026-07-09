import { useState, useEffect } from 'react'

// useLocalStorage behaves like useState but persists the value under `key`
// in window.localStorage, restoring it on the next page load. All reads and
// writes are guarded so a missing/blocked storage (private mode, quota) simply
// falls back to in-memory state instead of throwing.
export function useLocalStorage(key, initialValue) {
  const [value, setValue] = useState(() => {
    try {
      const stored = window.localStorage.getItem(key)
      return stored !== null ? JSON.parse(stored) : initialValue
    } catch {
      return initialValue
    }
  })

  useEffect(() => {
    try {
      window.localStorage.setItem(key, JSON.stringify(value))
    } catch {
      // storage unavailable or over quota — keep working from memory
    }
  }, [key, value])

  return [value, setValue]
}
