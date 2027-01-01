import assert from "node:assert/strict"

// Keep review preparation independent of plugin code and the candidate's dependencies.
export const privatePath = /\/(?:Volumes|Users|home)\/[^/\s]+\/|[a-z]:\\+Users\\+[^\\\r\n]+\\+/i

export function checkText(file, text) {
  assert.ok(!/[\r\0]|[ \t]+$/m.test(text) && text.endsWith("\n"), `Use LF and remove trailing whitespace: ${file}`)
  const credential = /(?:^|\n)[+ -]?-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:github_pat_|ghp_)[a-zA-Z0-9_]{30,}/
  assert.ok(!privatePath.test(text) && !credential.test(text), `Review possible private material: ${file}`)
}
