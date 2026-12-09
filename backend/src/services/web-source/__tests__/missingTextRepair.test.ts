import { describe, expect, it } from 'vitest'
import { applyMissingTextRepairs, findMissingTextRepairs } from '../missingTextRepair.js'

// Real cases from the 2026-12-08 cross-source scan (《藍白社》site-f／site-a、《大奉打更人》site-b).
const repaired = (primary: string, donors: string[]) =>
  applyMissingTextRepairs(primary, findMissingTextRepairs(primary, donors))

describe('findMissingTextRepairs', () => {
  it('inserts a clause the primary lost, taking the donor text verbatim', () => {
    const primary = '卡勒姆不耐煩地將墨窮扔進二樓道：「你怎麼又這麼自閉了！我不是給你買了新蠟筆嘛！」'
    const donor = '卡勒姆不耐煩地將墨窮扔進二樓小臥室，將其鎖在床上說道：“你怎麽又這麽自閉了！我不是給你買了新蠟筆嘛！”'
    expect(repaired(primary, [donor])).toBe('卡勒姆不耐煩地將墨窮扔進二樓小臥室，將其鎖在床上說道：「你怎麼又這麼自閉了！我不是給你買了新蠟筆嘛！」')
  })

  it("keeps the primary's punctuation when it already has some at the gap", () => {
    const primary = '這條狗竟硬生生咬下一塊，然後滿嘴血地爬向牆角。'
    const donor = '這條狗竟硬生生咬下一塊肉，然後滿嘴血地爬向牆角。'
    expect(repaired(primary, [donor])).toBe('這條狗竟硬生生咬下一塊肉，然後滿嘴血地爬向牆角。')
  })

  it("does not import the donor's quote style", () => {
    const primary = '如此也就難辦了，這東西太『隨』，原本還以為總算發現觸發條件了。'
    const donor = '如此也就難辦了，這東西太‘隨性’，原本還以為總算發現觸發條件了。'
    expect(repaired(primary, [donor])).toBe('如此也就難辦了，這東西太『隨性』，原本還以為總算發現觸發條件了。')
  })

  it('restores words a source dropped with its ad filter', () => {
    const primary = '並不是那兩萬重騎兵。而是他一造的情報系統。'
    const donor = '並不是那兩萬重騎兵。而是他一手打造的情報系統。'
    expect(repaired(primary, [donor])).toBe('並不是那兩萬重騎兵。而是他一手打造的情報系統。')
  })

  it('fills the gap when any source has it, even if another source lacks it too', () => {
    const primary = '這場爆炸徹底摧毀了齒輪，它現在就重生在藍白社研究部中。'
    const has = '這場爆炸徹底摧毀了齒輪，以及兩台量子計算機，它現在就重生在藍白社研究部中。'
    const lacks = '這場爆炸徹底摧毀了齒輪，它現在就重生在藍白社研究部中。'
    const repairs = findMissingTextRepairs(primary, [has, lacks])
    expect(repairs).toEqual([expect.objectContaining({ text: '以及兩台量子計算機', votes: { have: 1, lack: 2 } })])
  })

  it('leaves the text alone when every source lacks the same place', () => {
    const text = '墨窮心裡一動，松了口氣。他能很流暢地在線看一些視頻。'
    expect(findMissingTextRepairs(text, [text, text])).toEqual([])
  })

  it('treats regional terms as the same content', () => {
    const primary = '他們不知道歐拉只要離開肯亞就算任務結束了，覺得回愛爾蘭也不錯。'
    const donor = '他們不知道歐拉只要離開肯尼亞就算任務結束了，覺得回愛爾蘭也不錯。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('treats 福馬林 and 福爾馬林 as the same term', () => {
    const primary = '福馬林用空氣牆約束住火焰，然後扔進了深海基地的焚化爐。'
    const donor = '福爾馬林用空氣牆約束住火焰，然後扔進了深海基地的焚化爐。'
    expect(findMissingTextRepairs(`那外圍人員問道。\n\n${primary}`, [`那外圍人員問道。\n\n${donor}`])).toEqual([])
  })

  it('leaves masked text alone instead of doubling it', () => {
    const primary = '下一刻，眾人皆感覺到一**空氣凝固起來，裹住了一柄柄鋼劍。'
    const donor = '下一刻，眾人皆感覺到一波波空氣凝固起來，裹住了一柄柄鋼劍。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
    const masked = '你們還會記憶清除？是搜魂**嗎？陳默反而興奮起來了。'
    const donorMasked = '你們還會記憶清除？是搜魂大法**嗎？陳默反而興奮起來了。'
    expect(findMissingTextRepairs(masked, [donorMasked])).toEqual([])
  })

  it('ignores the OpenCC 著名 mis-conversion of 着', () => {
    const primary = '這一截就是肝？”苟爺比劃著脊梁骨道。亞當斯在一旁看不下去。'
    const donor = '這一截就是肝？」苟爺比劃著名脊梁骨道。亞當斯在一旁看不下去。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('never replaces a symbol the primary has', () => {
    const primary = '他體內流動著液化天然氣。零下162℃的東西，他的心臟是怎麼工作的？'
    const donor = '他體內流動著液化天然氣。零下162c的東西，他的心臟是怎麼工作的？'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('never inserts site boilerplate', () => {
    const primary = '墨窮推開門走了進去，看見苟爺正坐在沙發上看電視。'
    const donor = '墨窮推開門走了進去，更新最快的小說網，看見苟爺正坐在沙發上看電視。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('does not insert across a line break', () => {
    const primary = '墨窮推開門走了進去。\n\n看見苟爺正坐在沙發上看電視。'
    const donor = '墨窮推開門走了進去。\n\n他愣了一下。\n\n看見苟爺正坐在沙發上看電視。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('skips a donor that is another edition of the chapter', () => {
    const primary = '第六十一章的舊版內容：暴徒衝進了基地，墨窮被迫應戰，一路殺到地下三層。'
    const donor = '第六十一章的新版內容：口令被人洩露了，苟爺連夜召集所有社員開會討論。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('needs exact anchors on both sides', () => {
    const primary = '他說了一句話就走。'
    const donor = '他說了一句很長的話就走。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('fills a gap with exactly six matching characters on each side', () => {
    expect(repaired('甲乙丙丁戊己庚辛壬癸子丑', ['甲乙丙丁戊己很長庚辛壬癸子丑'])).toBe('甲乙丙丁戊己很長庚辛壬癸子丑')
  })

  it('leaves a gap with only five characters before it', () => {
    expect(findMissingTextRepairs('甲乙丙丁戊庚辛壬癸子丑寅卯', ['甲乙丙丁戊己庚辛壬癸子丑寅卯'])).toEqual([])
  })

  it('leaves a gap whose six-character anchor differs from the donor in one character', () => {
    expect(findMissingTextRepairs('甲乙丙丁戊己庚辛壬癸子丑寅', ['甲乙丙丁戊己很長庚辛壬癸子卯寅'])).toEqual([])
  })
})
