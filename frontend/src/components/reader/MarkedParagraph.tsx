import { useLayoutEffect, useRef } from 'react'
import type { CSSProperties } from 'react'
import type { RepairRange } from '../../api.js'
import { markParagraph } from '../../repairMarks.js'

interface MarkedParagraphProps {
  /** Runs of `children` filled in from other sources; painted as highlights, never as elements. */
  marks?: RepairRange[]
  style: CSSProperties
  children: string
}

/** A reader paragraph: one text node (progress anchors measure it), with repair marks layered on. */
export function MarkedParagraph({ marks, style, children }: MarkedParagraphProps) {
  const ref = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => (ref.current && marks?.length ? markParagraph(ref.current, marks) : undefined), [marks, children])
  return <p ref={ref} style={style}>{children}</p>
}
