// The reading look of GUI threads: an optional palette of their own (like
// terminals have) plus font, size and line width. Applied as CSS variables
// on the thread surface, so nothing outside the thread changes.
import type { CSSProperties } from 'react'
import type { AppearanceSettings, GuiThemeName } from '../../core/types'
import { useConductorSelector, shallowEqual } from '../../store'

export const GUI_THEMES: [GuiThemeName, string][] = [
  ['auto', 'Match app'], ['dark', 'Dark'], ['midnight', 'Midnight'], ['forest', 'Forest'],
  ['light', 'Light'], ['paper', 'Paper'], ['sakura', 'Sakura'],
]
export const GUI_FONTS: [NonNullable<AppearanceSettings['guiFont']>, string, string][] = [
  ['sans', 'Sans', 'var(--font-sans)'],
  ['serif', 'Serif', "'Iowan Old Style', 'Charter', 'Georgia', serif"],
  ['system', 'System', 'system-ui, -apple-system, sans-serif'],
  ['mono', 'Mono', 'var(--font-mono)'],
]
export const GUI_WIDTHS: [NonNullable<AppearanceSettings['guiWidth']>, string, number][] = [
  ['narrow', 'Narrow', 680], ['normal', 'Normal', 800], ['wide', 'Wide', 1060],
]
export const GUI_SIZE = { min: 13, max: 19, default: 15 }

export interface GuiLook { theme: GuiThemeName; font: NonNullable<AppearanceSettings['guiFont']>; size: number; width: NonNullable<AppearanceSettings['guiWidth']> }

export function guiLook(a: AppearanceSettings | undefined): GuiLook {
  const size = a?.guiTextSize
  return {
    theme: a?.guiTheme ?? 'auto',
    font: a?.guiFont ?? 'sans',
    size: typeof size === 'number' && size >= GUI_SIZE.min && size <= GUI_SIZE.max ? size : GUI_SIZE.default,
    width: a?.guiWidth ?? 'normal',
  }
}

/** Props for a thread surface: theme attribute and reading variables. */
export function guiSurfaceProps(look: GuiLook): { className: string; 'data-gui-theme'?: string; style: CSSProperties } {
  return {
    className: 'gui-surface gui-theme',
    ...(look.theme !== 'auto' && { 'data-gui-theme': look.theme }),
    style: {
      '--gui-font': GUI_FONTS.find(f => f[0] === look.font)![2],
      '--gui-size': look.size + 'px',
      '--gui-width': GUI_WIDTHS.find(w => w[0] === look.width)![2] + 'px',
    } as CSSProperties,
  }
}

export function useGuiLook(): GuiLook {
  const a = useConductorSelector(s => s.settings.appearance, shallowEqual)
  return guiLook(a)
}

// Swatch colors for each palette: background, panel, accent.
export const SWATCH: Record<string, [string, string, string]> = {
  dark: ['#121317', '#1b1d22', '#f5c451'], midnight: ['#081020', '#0a101f', '#6fa8ff'],
  forest: ['#09110c', '#0b120d', '#5fd68b'], light: ['#f7f8fa', '#ffffff', '#b07d10'],
  paper: ['#f4efe4', '#f7f2e6', '#8a6d1f'], sakura: ['#fbf5f6', '#fffbfc', '#c14e6e'],
}
