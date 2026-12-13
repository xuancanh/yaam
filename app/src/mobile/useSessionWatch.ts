import { useEffect } from 'react'
import { sendCommand } from './api'
import { useReclaim } from './reclaim'

export function useSessionWatch(sessionId: string, waiting = false) {
  useEffect(() => {
    void sendCommand({ kind: 'session_watch', id: sessionId }).catch(() => {})
    return () => { void sendCommand({ kind: 'session_unwatch', id: sessionId }).catch(() => {}) }
  }, [sessionId])
  // After a lost watch command a healthy stream can still lack this session.
  // Only retry the read subscription, never a prompt or decision.
  useEffect(() => {
    if (!waiting) return
    const retry = setInterval(() => {
      if (!document.hidden) void sendCommand({ kind: 'session_watch', id: sessionId }).catch(() => {})
    }, 5000)
    return () => clearInterval(retry)
  }, [sessionId, waiting])
  useReclaim(() => { void sendCommand({ kind: 'session_watch', id: sessionId }).catch(() => {}) })
}
