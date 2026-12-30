---
name: Raph Reader Night Shelf
description: "Personal zh-Hant long-form TXT/web novel reader PWA. Chrome stays dark and quiet; the reading surface belongs to the user's own theme settings."
colors:
  canvas: "#000000"          # html/body/#root
  surface: "neutral-900"     # dialogs, cards
  surfaceDeep: "neutral-950" # panels, inputs
  hover: "neutral-800"
  border: "neutral-700"      # default; neutral-800 for subtle dividers
  text: "neutral-100"        # primary; neutral-300/400 secondary/meta, neutral-500 disabled hints
  primaryAction: "emerald-500 fill, neutral-950 text, hover emerald-400"
  positiveOutline: "emerald-700 border, emerald-100 text, hover bg emerald-950"
  confirmInfo: "cyan-700 border, cyan-900/40 bg, cyan-100 text, hover cyan-900/60"
  infoOutline: "cyan-700 border, cyan-100 text, hover bg cyan-950"   # secondary confirm/info actions
  infoBanner: "cyan-800 border, cyan-950 bg, cyan-100 text; its buttons cyan-600 border, cyan-50 text, hover cyan-900"
  warning: "amber-700 border, amber-950 bg (alerts), amber-100 text"
  destructive: "red-700/800 border, red-900/40 or red-950 bg, red-100/200 text"
  toggleOn: "teal-500"          # ReaderSettingsPanel switch only; existing exception, do not spread
  currentChapter: "#059669 (emerald-600) text"  # ChapterPanel current row; the panel otherwise follows reader theme colors
typography:
  ui: "Tailwind default sans; text-sm body, text-xs meta, text-base dialog titles (font-semibold)"
  reading: "User-controlled (fontSize, lineHeight, letterSpacing, fontWeight, colors) — never hard-code in reader view"
shape:
  radius: "rounded (4px) default; rounded-lg only for dialog shells; rounded-full only for pills/dots"
  spacing: "px-3 py-2 buttons, gap-2 rows, p-4 dialogs, p-3 alert boxes"
  touch: "min-h-11 on mobile, sm:min-h-9"
---

## Principles
- Chrome serves the text: no gradients, no glows, no decorative illustration.
- Shadows only on layers floating above the page: `shadow-xl` for `Dialog` and the desktop `PanelOverlay` shell; `shadow-lg` for reader-view popovers and dialogs (progress conflict, stale shared progress, source switch) and the mobile toolbar drawer (`md:shadow-none` when docked); plain `shadow` for the floating TXT mismatch notice, the end-of-book 已讀完 prompt and the settings toggle knob. In-flow cards, rows and buttons get none; the library page has no shadows.
- Color carries meaning, never decoration: emerald = create/primary, cyan = confirm/info, amber = caution, red = destructive/error. Everything else is neutral.
- Outline buttons by default (`border` + transparent bg + hover tint); only the single primary action on a screen is filled.
- Copy is zh-Hant; keep English technical labels (TXT, PWA, URL) as-is.

## Components
- Dialog: `fixed inset-0 bg-black/60` backdrop → `max-w-sm rounded-lg border-neutral-700 bg-neutral-900 p-4`; Escape closes; confirm in cyan, destructive confirm in red.
- Alert banner: `role="alert" rounded border p-3` with warning or destructive palette; action buttons inside use the same hue outline.
- Panels (settings, chapters): reuse `PanelOverlay` + sticky tabs; do not create new modal patterns.
- Reader opening state: the reading column stays `visibility: hidden` (rows still lay out for the restore) until the saved position is restored, at most 6 s; meanwhile a centered `role="status"` line in the reader's own text color at 60% opacity. No spinner or bar.
- Repair marks (text filled in from other sources): painted with the CSS Custom Highlight API over the paragraph's single text node, never as wrapping elements, so layout and progress anchors stay put. Style and color are user settings (主題 → 補字標示); colors come only from the 橘 #d9480f／藍 #1c7ed6／綠 #2f9e44 swatches, chosen to read on every theme preset.
- 已讀完 section (library, below the shelf): a full-width neutral outline toggle `已讀完 · N 本` with `aria-expanded`, collapsed by default, open state per device; its cards are ordinary book cards. Chapters published since marking show as cyan meta text `+N 新章`.
- External link row (library footer): `border-t border-neutral-800` divider, then a full-width neutral outline `<a>` with a trailing `↗` in neutral-500; opens in a new tab.

## Don't
- Don't add a new hue (indigo/violet/rose) or Tailwind theme tokens without updating this file.
- Don't use rounded-xl/2xl cards, card grids with hero headers, or "dashboard" stat tiles.
- Don't style the reading viewport with fixed colors or fonts — it must follow user settings.
