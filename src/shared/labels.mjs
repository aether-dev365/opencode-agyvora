import { stripVTControlCharacters } from "node:util"

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" })

export function shortLabel(text, limit) {
  if (!limit || text.length <= limit) return text
  const end = graphemes.segment(text).containing(limit - 1).index
  return text.slice(0, end) + "…"
}

// For labels only. Keep the joiner in emoji sequences, but no standalone
// format characters. Check sensitive labels before shortening them.
export function singleLine(value, limit) {
  if (typeof value !== "string") return ""
  const text = stripVTControlCharacters(value)
    .replace(/(?!\u200d)[\p{Cf}\p{Cs}\ufffd]/gu, "")
    .replace(
      /(?<!\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?)\u200d|\u200d(?!\p{Extended_Pictographic})/gu,
      "",
    )
    .replace(/[\s\u0085]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim()
  return shortLabel(text, limit)
}
