import { describe, expect, it } from 'vitest'
import { applyMissingTextRepairs, type MissingTextRepair } from '../missingTextRepair.js'
import { repairedRanges } from '../repairRanges.js'

function marked(primary: string, repairs: MissingTextRepair[]): string[] {
  const text = applyMissingTextRepairs(primary, repairs)
  return repairedRanges(repairs).map(({ start, end }) => text.slice(start, end))
}

const votes = { have: 1, lack: 1 }

describe('repairedRanges', () => {
  it('locates an insertion in the repaired text', () => {
    expect(marked('二樓道：', [{ at: 2, text: '小臥室', votes }])).toEqual(['小臥室'])
  })

  it('locates a mask replacement whose text is longer or shorter than the mask', () => {
    expect(marked('因為**。', [{ at: 2, text: '天災人禍', replace: 2, votes }])).toEqual(['天災人禍'])
    expect(marked('因為****。', [{ at: 2, text: '人禍', replace: 4, votes }])).toEqual(['人禍'])
  })

  it('locates several repairs in one chapter, given in any order', () => {
    const primary = '甲乙丙丁戊**己庚'
    const repairs: MissingTextRepair[] = [
      { at: 7, text: '辛壬', votes },
      { at: 5, text: '雷鋒同志', replace: 2, votes },
      { at: 1, text: '子', votes },
    ]
    expect(marked(primary, repairs)).toEqual(['子', '雷鋒同志', '辛壬'])
    expect(repairedRanges(repairs)).toEqual([
      { start: 1, end: 2 },
      { start: 6, end: 10 },
      { start: 10, end: 12 },
    ])
  })

  it('returns nothing for a chapter without repairs', () => {
    expect(repairedRanges([])).toEqual([])
  })
})
