// A template's model and approval level, applied to a GUI agent through its
// own settings once it connects (before the template's first message).
import type { GuiOption } from '../../core/types'

export type Approval = 'safe' | 'edits' | 'full'

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

/** The agent's model value that best matches a template's model name. */
export function pickModel(option: GuiOption | undefined, wanted: string | undefined): string | undefined {
  const w = norm(wanted ?? '')
  if (!option || !w) return
  const exact = option.options.find(o => norm(o.value) === w || norm(o.name) === w)
  const loose = exact ?? option.options.find(o => norm(o.value).includes(w) || norm(o.name).includes(w))
  return loose && loose.value !== option.current ? loose.value : undefined
}

const MODE: Record<Approval, RegExp> = {
  safe: /^(default|ask|askbeforeedits|manual|suggest|readonly|plan)$/,
  edits: /accept.*edit|autoedit|autoaccept/,
  full: /bypass|fullaccess|yolo|dangerous|never|full/,
}

/** The mode control and value that match an approval level, if the agent has one. */
export function pickMode(controls: GuiOption[] | undefined, approval: Approval | undefined): { option: GuiOption; value: string } | undefined {
  if (!approval) return
  const option = controls?.find(c => /mode|permission|approval/i.test(c.id + ' ' + (c.label ?? '')) && !c.boolean)
  const value = (option?.options.find(o => MODE[approval].test(norm(o.value))) ?? option?.options.find(o => MODE[approval].test(norm(o.name))))?.value
  return option && value && value !== option.current ? { option, value } : undefined
}
