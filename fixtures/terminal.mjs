// Replay the cursor-addressed updates emitted by OpenTUI in the 160x52 test
// terminal. The stream also contains old frames, titles and color changes.
export function visibleText(raw) {
  const cells = Array(160 * 52).fill(" ")
  let row = 0,
    col = 0,
    saved = [0, 0]
  for (const [part] of raw.matchAll(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|[\s\S]/gu)) {
    if (part.startsWith("\x1b")) {
      if (part === "\x1b[?1049l") return ""
      if (part === "\x1b[?1049h") cells.fill(" ")
      if (!/^\x1b\[[\d;]*[a-zA-Z]$/.test(part)) continue
      const [a, b] = part.slice(2, -1).split(";").map(Number)
      const pos = row * 160 + col
      switch (part.at(-1)) {
        case "s":
          saved = [row, col]
          break
        case "u":
          ;[row, col] = saved
          break
        case "H":
        case "f":
          row = (a || 1) - 1
          col = (b || 1) - 1
          break
        case "J":
          cells.fill(" ", a ? 0 : pos, a === 1 ? pos + 1 : cells.length)
          break
        case "K":
          cells.fill(" ", a ? row * 160 : pos, a === 1 ? pos + 1 : (row + 1) * 160)
          break
      }
    } else if (part === "\r") col = 0
    else if (part === "\n") row++
    else if (part >= " " && row < 52 && col < 160) {
      cells[row * 160 + col++] = part
      if (/[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u.test(part) && col < 160) cells[row * 160 + col++] = ""
    }
  }
  return Array.from({ length: 52 }, (_, y) =>
    cells
      .slice(y * 160, (y + 1) * 160)
      .join("")
      .trimEnd(),
  ).join("\n")
}
