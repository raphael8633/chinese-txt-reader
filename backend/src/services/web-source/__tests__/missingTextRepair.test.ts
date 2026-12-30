import { describe, expect, it } from 'vitest'
import { applyMissingTextRepairs, findMissingTextRepairs, isOtherEdition } from '../missingTextRepair.js'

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

  it("replaces a masked word with the donor's text instead of doubling it", () => {
    expect(repaired('下一刻，眾人皆感覺到一**空氣凝固起來，裹住了一柄柄鋼劍。', ['下一刻，眾人皆感覺到一波波空氣凝固起來，裹住了一柄柄鋼劍。']))
      .toBe('下一刻，眾人皆感覺到一波波空氣凝固起來，裹住了一柄柄鋼劍。')
    // 《藍白社》site-a 第353章 masks 狙擊; site-f has it.
    expect(repaired('他從背後抽出了一把*槍，對準了遠處的那名刺客。', ['他從背後抽出了一把狙擊槍，對準了遠處的那名刺客。']))
      .toBe('他從背後抽出了一把狙擊槍，對準了遠處的那名刺客。')
    expect(repaired('他從背後抽出了一把＊＊槍，對準了遠處的那名刺客。', ['他從背後抽出了一把狙擊槍，對準了遠處的那名刺客。']))
      .toBe('他從背後抽出了一把狙擊槍，對準了遠處的那名刺客。')
  })

  it("keeps the primary's punctuation around a mask and leaves masks no source can fill", () => {
    expect(repaired('他猛地站起來大聲喊道：「**，你們都給我滾出去！」眾人一愣。', ['他猛地站起來大聲喊道：“混蛋，你們都給我滾出去！”眾人一愣。']))
      .toBe('他猛地站起來大聲喊道：「混蛋，你們都給我滾出去！」眾人一愣。')
    // The donor masks the same word, or has nothing there either.
    const masked = '你們還會記憶清除？是搜魂**嗎？陳默反而興奮起來了。'
    expect(findMissingTextRepairs(masked, ['你們還會記憶清除？是搜魂大法**嗎？陳默反而興奮起來了。'])).toEqual([])
    expect(findMissingTextRepairs('他猛地一發**力，將那塊巨石推下了山崖。', ['他猛地一發力，將那塊巨石推下了山崖。'])).toEqual([])
  })

  it('matches anchors across variant character forms such as 範/范 and 隻/只', () => {
    expect(repaired('他們必須遵守這個規範才更能保護大家安全。', ['他們必須遵守這個規范我們才更能保護大家安全。']))
      .toBe('他們必須遵守這個規範我們才更能保護大家安全。')
    expect(repaired('一隻黑貓蹲在牆頭看著院子裡的人。', ['一只黑貓蹲在牆頭靜靜看著院子里的人。']))
      .toBe('一隻黑貓蹲在牆頭靜靜看著院子裡的人。')
  })

  // 《藍白社》第二十五章：site-f／site-a 遮成 **，site-g（簡體）有原詞。
  it("fills a traditional primary's mask from a simplified source, in traditional script", () => {
    const primary = '「實在不行，你就說他叫**。好吧？就這麼辦吧，我還有事先走了，再見。」'
    const donor = '“实在不行，你就说他叫雷锋。好吧？就这么办吧，我还有事先走了，再见。”'
    expect(repaired(primary, [donor])).toBe('「實在不行，你就說他叫雷鋒。好吧？就這麼辦吧，我還有事先走了，再見。」')
  })

  it("fills a simplified primary's mask from a traditional source, in simplified script", () => {
    const primary = '“什么做好事不留名，什么**，都分明是在嘲讽自己。”'
    const donor = '「什麼做好事不留名，什麼雷鋒，都分明是在嘲諷自己。」'
    expect(repaired(primary, [donor])).toBe('“什么做好事不留名，什么雷锋，都分明是在嘲讽自己。”')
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

  it('never inserts site boilerplate from a source in the other script', () => {
    const primary = '墨穷推开门走了进去，看见苟爷正坐在沙发上看电视。'
    const donor = '墨窮推開門走了進去，手機版閱讀網址，看見苟爺正坐在沙發上看電視。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('does not insert across a line break', () => {
    const primary = '墨窮推開門走了進去。\n\n看見苟爺正坐在沙發上看電視。'
    const donor = '墨窮推開門走了進去。\n\n他愣了一下。\n\n看見苟爺正坐在沙發上看電視。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  // 《藍白社》第四百九十一章 屠龍者：site-f／site-a 為「因為**。」，site-g 有「人禍」。
  it('fills a mask that ends a paragraph', () => {
    const primary = '與其說是天災，更多的其實是因為**。\n\n這邊的情況，社團也管不了。'
    const donor = '与其说是天灾，更多的其实是因为人祸。\n\n这边的情况，社团也管不了。'
    expect(repaired(primary, [donor])).toBe('與其說是天災，更多的其實是因為人禍。\n\n這邊的情況，社團也管不了。')
  })

  it('fills a mask that opens a paragraph', () => {
    const primary = '尤為根本解決之根本解決。」\n\n***：「中國文字，既難載新事新理。」'
    const donor = '尤為根本解決之根本解決。」\n\n魯迅：「中國文字，既難載新事新理。」'
    expect(repaired(primary, [donor])).toBe('尤為根本解決之根本解決。」\n\n魯迅：「中國文字，既難載新事新理。」')
  })

  it("leaves a paragraph-end mask when the source's text sits on the other side of the break", () => {
    const primary = '更多的其實是因為**。\n\n這邊的情況，社團也管不了。'
    const donor = '更多的其實是因為。\n\n人禍這邊的情況，社團也管不了。'
    expect(findMissingTextRepairs(primary, [donor])).toEqual([])
  })

  it('leaves a paragraph-end mask when the source has text on both sides of the break', () => {
    const primary = '更多的其實是因為**。\n\n這邊的情況，社團也管不了。'
    const donor = '更多的其實是因為人禍。\n\n他說這邊的情況，社團也管不了。'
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

describe('isOtherEdition', () => {
  const base = '墨窮推開門走了進去，看見苟爺正坐在沙發上看電視。卡勒姆不耐煩地將墨窮扔進二樓小臥室，將其鎖在床上說道：「你怎麼又這麼自閉了！我不是給你買了新蠟筆嘛！」'

  it('keeps one edition across lost words, punctuation and character forms', () => {
    expect(isOtherEdition(base, base.replace('小臥室，將其鎖在床上', ''))).toBe(false)
    expect(isOtherEdition(base, base.replace(/裡/g, '里').replace('「', '“').replace('」', '”').replace('麼', '么'))).toBe(false)
  })

  it('keeps one edition across a simplified copy', () => {
    const simplified = '墨穷推开门走了进去，看见苟爷正坐在沙发上看电视。卡勒姆不耐烦地将墨穷扔进二楼小卧室，将其锁在床上说道：“你怎么又这么自闭了！我不是给你买了新蜡笔嘛！”'
    expect(isOtherEdition(base, simplified)).toBe(false)
  })

  it('tells apart a rewritten chapter', () => {
    const rewritten = '墨窮推開門走了進去。屋裡空無一人，只有一台舊電視機還開著，畫面上滿是雪花。他關掉電視，轉身上樓，發現臥室的門被人從裡面反鎖了。'
    expect(isOtherEdition(base, rewritten)).toBe(true)
  })
})
