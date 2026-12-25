// Global (non-domain) UI lifecycle effects: surface background failures to the
// dev/webview console, and the ⌘K / Escape global keyboard shortcuts. No domain
// state of its own — drives the store only through dispatch.
import { useEffect } from 'react'
import { dispatch, useAppStore } from '../core/store'
import { setGithubTokenSource } from '../infrastructure/native/http'
import { focusSessionIn, workspaceTabOrder, activeSessionId } from '../domains/session/layout-state'
import { requestQuickShellToggle } from '../domains/session/QuickShell'
import { requestPanel } from '../domains/session/pane-panel-bus'
import { applyAppearance, steppedUiScale } from './appearance'
import { checkAppUpdate } from '../infrastructure/native/app-update'
import { driveKeepAwake } from './keep-awake'
import { hookConsole } from '../core/debug-log'
import { osNotify } from '../infrastructure/native/notify'
import type { ConductorActions } from './actions'
import { attentionTotal } from '../domains/session/attention-rollup'
import { contributedCommands } from '../domains/addons/contributions'
import { eventKey, matchLink } from '../core/addon-contributes'
import { activeContributors } from '../domains/addons/contributions'
import { setTerminalLinkInterceptor, terminalSelection } from '../core/terminals'
import { setDockBadge } from '../infrastructure/native/windows'
import { isSatelliteWindow } from '../core/window-role'

// GitHub fetchers read the PAT lazily from the live store (set once, module scope)
setGithubTokenSource(() => useAppStore.getState().settings.githubToken ?? '')

// mirror console.error/warn into the in-app debug log (Settings → Developer)
hookConsole()

/** Selected text for a contributed command: the terminal's selection, else the page's. */
const selectionFor = (sid: string | null | undefined): string =>
  (sid ? terminalSelection(sid) : '') || window.getSelection()?.toString() || ''

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

export function useGlobalEffects(actions?: Pick<ConductorActions, 'jumpToAttention' | 'runAddonContribution' | 'newThread'>): void {
  // appearance: stamp theme/density/typography onto <html> now and on every
  // settings change; re-resolve the 'system' theme when the OS scheme flips
  useEffect(() => {
    let current = useAppStore.getState().settings.appearance
    applyAppearance(current)
    const unsub = useAppStore.subscribe(s => {
      const next = s.settings.appearance
      if (next === current) return
      current = next
      applyAppearance(next)
    })
    const mq = window.matchMedia?.('(prefers-color-scheme: light)')
    const onScheme = () => applyAppearance(useAppStore.getState().settings.appearance)
    mq?.addEventListener?.('change', onScheme)
    return () => {
      unsub()
      mq?.removeEventListener?.('change', onScheme)
    }
  }, [])

  // update checks: once shortly after launch (delayed so startup work settles),
  // then every 24h for long-running instances. A newer release only surfaces as
  // an OS notification — install stays a deliberate Settings → General click.
  useEffect(() => {
    let notified = ''
    const check = async () => {
      try {
        const update = await checkAppUpdate()
        // notify once per version per run, not on every daily re-check
        if (update && update.version !== notified && useAppStore.getState().settings.osNotifications !== false) {
          notified = update.version
          void osNotify('YAAM update available', `Version ${update.version} is ready — install it from Settings → General.`)
        }
      } catch { /* offline or endpoint missing — the manual check still exists */ }
    }
    const timer = window.setTimeout(check, 20_000)
    const daily = window.setInterval(check, 24 * 60 * 60 * 1000)
    return () => {
      window.clearTimeout(timer)
      window.clearInterval(daily)
    }
  }, [])

  // keep-awake: hold/release the idle-sleep assertion as settings and session
  // activity change (Settings → General → POWER)
  useEffect(() => driveKeepAwake(() => useAppStore.getState(), fn => useAppStore.subscribe(fn)), [])

  // surface background failures that would otherwise vanish (the webview console
  // reaches the dev log / devtools — the app shows no crash UI)
  useEffect(() => {
    const onRejection = (e: PromiseRejectionEvent) => console.error('[yaam] unhandled rejection:', e.reason)
    const onError = (e: ErrorEvent) => console.error('[yaam] uncaught error:', e.message, e.error)
    window.addEventListener('unhandledrejection', onRejection)
    window.addEventListener('error', onError)
    return () => {
      window.removeEventListener('unhandledrejection', onRejection)
      window.removeEventListener('error', onError)
    }
  }, [])

  // Dock badge = sessions waiting on the user (blocked or finished unseen).
  // Main window only: a satellite owns no badge of its own.
  useEffect(() => {
    if (isSatelliteWindow()) return
    let last = -1
    const sync = () => {
      const n = attentionTotal(useAppStore.getState())
      if (n !== last) { last = n; void setDockBadge(n) }
    }
    sync()
    const off = useAppStore.subscribe(sync)
    return () => { off(); void setDockBadge(0) }
  }, [])

  // Terminal links ⌘/Ctrl-clicked: an addon link handler gets first refusal.
  useEffect(() => {
    if (!actions) return
    setTerminalLinkInterceptor((sessionId, url) => {
      const st = useAppStore.getState()
      const hit = matchLink(activeContributors(st), url)
      if (!hit) return false
      actions.runAddonContribution(hit.addon.id, hit.handler, { url, sessionId, cwd: st.agents.find(a => a.id === sessionId)?.cwd })
      return true
    })
    return () => setTerminalLinkInterceptor(null)
  }, [actions])

  // Global keyboard shortcuts. ⌘ on mac / Ctrl elsewhere, except inside the
  // terminal where Ctrl belongs to the CLI (Ctrl+_ etc.) — there only ⌘ works.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const inTerminal = !!(e.target as HTMLElement | null)?.closest?.('.xterm')
      const mod = e.metaKey || (e.ctrlKey && !inTerminal)
      const zoom = (dir: -1 | 0 | 1) => {
        e.preventDefault()
        dispatch(s => ({
          ...s,
          settings: { ...s.settings, appearance: { ...s.settings.appearance, uiScale: steppedUiScale(s.settings.appearance?.uiScale, dir) } },
        }))
      }
      // focus the workspace session at `ix` in tab order (or step by `dir`)
      const jumpTab = (ix?: number, dir?: -1 | 1) => {
        e.preventDefault()
        dispatch(s => {
          const order = workspaceTabOrder(s)
          if (!order.length) return s
          let target: string | undefined
          if (ix !== undefined) target = order[ix]
          else {
            const cur = order.indexOf(activeSessionId(s) ?? '')
            target = order[(cur + (dir ?? 1) + order.length) % order.length]
          }
          return target ? focusSessionIn(s, target) : s
        })
      }

      // addon-contributed shortcuts (validated at install never to shadow ours)
      const combo = actions && (e.altKey || e.shiftKey) ? eventKey(e, IS_MAC) : null
      const hit = combo ? contributedCommands(useAppStore.getState()).find(c => c.command.key === combo) : undefined
      if (hit && actions) {
        e.preventDefault()
        const st = useAppStore.getState()
        const sid = activeSessionId(st)
        actions.runAddonContribution(hit.addon.id, hit.command, {
          commandId: hit.command.id,
          ...(sid ? { sessionId: sid, cwd: st.agents.find(x => x.id === sid)?.cwd } : {}),
          ...(selectionFor(sid) ? { selection: selectionFor(sid).slice(0, 4000) } : {}),
        })
        return
      }

      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        dispatch(s => ({ ...s, paletteOpen: !s.paletteOpen, paletteQuery: '' }))
      } else if (mod && !e.altKey && (e.key === '=' || e.key === '+')) {
        zoom(1) // ⌘/Ctrl + — zoom in (the '=' key without shift)
      } else if (mod && !e.altKey && (e.key === '-' || e.key === '_')) {
        zoom(-1) // ⌘/Ctrl − — zoom out
      } else if (mod && !e.altKey && e.key === '0') {
        zoom(0) // ⌘/Ctrl 0 — reset zoom
      } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 't' && actions) {
        e.preventDefault() // ⌘T: new GUI thread
        actions.newThread()
      } else if (mod && !e.altKey && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault() // ⌘⇧T: new terminal session
        dispatch(s => ({ ...s, view: 'workspace', newSessionOpen: true, newSessionCwd: undefined }))
      } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault() // ⌘N — new board task
        dispatch(s => ({ ...s, view: 'board', newTaskOpen: true }))
      } else if (mod && !e.altKey && e.key === ',') {
        e.preventDefault() // ⌘, — settings (macOS convention)
        dispatch(s => ({ ...s, view: 'settings' }))
      } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j' && useAppStore.getState().view === 'workspace') {
        // ⌘J — toggle the active session's quick shell panel (VS Code parity)
        const sid = activeSessionId(useAppStore.getState())
        if (sid) {
          e.preventDefault()
          requestQuickShellToggle(sid)
        }
      } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && useAppStore.getState().view === 'workspace') {
        // ⌘⇧F — search in the active session's files
        const sid = activeSessionId(useAppStore.getState())
        if (sid && requestPanel(sid, 'search')) e.preventDefault()
      } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a' && actions) {
        e.preventDefault() // ⌘⇧A — next session that needs you (blocked first, then unseen)
        actions.jumpToAttention()
      } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault() // ⌘B — toggle the Master chat panel
        dispatch(s => ({ ...s, settings: { ...s.settings, sidebarHidden: !s.settings.sidebarHidden } }))
      } else if (mod && !e.altKey && e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault() // ⌘⇧B — toggle the navigation rail
        dispatch(s => ({ ...s, settings: { ...s.settings, railHidden: !s.settings.railHidden } }))
      } else if (mod && !e.altKey && /^[1-9[\]{}]$/.test(e.key) && useAppStore.getState().view === 'workspace' && useAppStore.getState().settings.workMode === 'runs') {
        // the Sidebar layout's run list owns ⌘1–9 and ⌘⇧[ / ] (RunControl)
      } else if (mod && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key) && useAppStore.getState().view === 'workspace') {
        // ⌘1–9 — jump to the nth session tab (Mission Control owns these on the board)
        jumpTab(Number(e.key) - 1)
      } else if (mod && e.shiftKey && (e.key === ']' || e.key === '}') && useAppStore.getState().view === 'workspace') {
        jumpTab(undefined, 1) // ⌘⇧] — next session tab (Mission Control owns these on its deck)
      } else if (mod && e.shiftKey && (e.key === '[' || e.key === '{') && useAppStore.getState().view === 'workspace') {
        jumpTab(undefined, -1) // ⌘⇧[ — previous session tab
      } else if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab' && useAppStore.getState().view === 'workspace') {
        jumpTab(undefined, e.shiftKey ? -1 : 1) // Ctrl(+Shift)+Tab — cycle tabs
      } else if (e.key === 'Escape') {
        dispatch(s => ({ ...s, paletteOpen: false, notifOpen: false, drawer: null, newSessionOpen: false, newTaskOpen: false }))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [actions])
}
