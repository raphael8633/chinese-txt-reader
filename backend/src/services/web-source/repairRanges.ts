import type { MissingTextRepair } from './missingTextRepair.js'

/** A filled-in run in the served chapter text: UTF-16 offsets, end exclusive. */
export interface RepairRange { start: number; end: number }

/**
 * Where each repair's text sits once {@link applyMissingTextRepairs} has applied them all.
 * Repair positions refer to the text before repair, so each range shifts by what the
 * earlier repairs inserted (less the mask they replaced).
 */
export function repairedRanges(repairs: MissingTextRepair[]): RepairRange[] {
  let shift = 0
  return [...repairs].sort((x, y) => x.at - y.at).map((repair) => {
    const start = repair.at + shift
    shift += repair.text.length - (repair.replace ?? 0)
    return { start, end: start + repair.text.length }
  })
}
