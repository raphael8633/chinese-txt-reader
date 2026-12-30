import { Converter } from 'opencc-js'

const traditionalToSimplified = Converter({ from: 'tw', to: 'cn' })
const simplifiedToTraditional = Converter({ from: 'cn', to: 'tw' })

export function toSimplifiedQuery(text: string): string {
  return traditionalToSimplified(text)
}

export function toTraditionalTitle(text: string): string {
  return simplifiedToTraditional(text)
}
