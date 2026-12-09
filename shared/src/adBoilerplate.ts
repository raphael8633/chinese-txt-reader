/**
 * Pirate-site boilerplate that uploaders copy into web-source chapters along with the body.
 * The reader strips it at display time so cached and offline chapter text stays verbatim.
 * Whole-line rules only look at the first HEAD_LINES and last TAIL_LINES non-empty lines;
 * suffix rules strip a fragment glued to the end of any line. Every rule is anchored to a
 * complete known template, so prose that merely mentions 網址 or 首發 is left alone.
 * Cases: shared/src/__fixtures__/ad-boilerplate-cases.json.
 */

const HEAD_LINES = 3
const TAIL_LINES = 5

const LINE_RULES: RegExp[] = [
  /^歡迎您的光臨，請記住本站地址[:：]，手機閱讀，以便隨時閱讀小說《[^》]{1,40}》最新章節(?:\.{3}|…{1,2})?$/,
  /^手機站全新改版升級地址[:：]，數據和書簽與電腦站同步，無廣告清新閱讀！$/,
  /^親，點擊進去，給個好評唄，分數越高更新越快，據說給新打滿分的最後都找到了漂亮的老婆哦！$/,
  /^(?:天才)?(?:一秒記住)?本站地址[:：](?:。(?:搜狗小說)?手機版閱讀網址[:：])?$/,
  /^(?:1秒記住愛尚小說網|請記住本書首發域名|請記住本書域名|請記住本域名)[:：](?:風雲小說閱讀網)?。?(?:手機版閱讀網址[:：]|[:：])?$/,
  /^[:：]。[:：]$/,
  /^\/txt\/\d+\/。_$/,
  /^【一個免費看書的換源軟體，安卓手機需googleplay下載安裝，蘋果手機需登陸非中國大陸賬戶下載安裝】$/,
  /^佰度搜索 噺八壹中文網 м\. 無廣告詞$/,
  /^https?:\/最快更新！無GG！$/,
  // A line that ends in a bare scheme with the address scrubbed: 藍白社https://, (https://), 本書手機閱讀:https://
  /^[^\s。！？”」]{0,20}?[(（]?https?:\/{0,3}[)）]?$/,
]

const SUFFIX_RULES: RegExp[] = [
  /\s*(?:更新最快)?電腦端[:：]{1,2}(?:https?:)?\/{1,3}(?:首發)?$/,
  /首發(?:https?:\/\/)+$/,
]

export function stripAdBoilerplate(text: string): string {
  const lines = text.split('\n')
  const nonEmpty: number[] = []
  lines.forEach((line, index) => { if (line.trim()) nonEmpty.push(index) })
  const edge = new Set([...nonEmpty.slice(0, HEAD_LINES), ...nonEmpty.slice(-TAIL_LINES)])

  let changed = false
  const kept: string[] = []
  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (!trimmed) { kept.push(line); return }
    if (edge.has(index) && LINE_RULES.some((rule) => rule.test(trimmed))) { changed = true; return }
    let stripped = line
    for (const rule of SUFFIX_RULES) stripped = stripped.replace(rule, '')
    if (stripped === line) { kept.push(line); return }
    changed = true
    // Prose stays even if what is left looks like an edge rule: only whole original lines are dropped.
    if (stripped.trim()) kept.push(stripped)
  })
  if (!changed) return text
  // A removed head ad leaves its blank separator first; the chapter heading match reads line one.
  while (kept.length > 0 && !kept[0].trim()) kept.shift()
  return kept.join('\n')
}
