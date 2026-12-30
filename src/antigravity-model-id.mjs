// limit-wait.md "Part 1": Aiterm lists Antigravity as family + effort; a stored `<family>-<effort>` name is read as that pair.
// The saved effort wins over the suffix, as Aiterm launches it. The caller applies this to harness antigravity only.
export function antigravityModelId(model, effort) {
  const match = /^(.+)-(low|medium|high|xhigh|max)$/u.exec(model ?? '')
  return match ? { model: match[1], reasoningEffort: effort || match[2] } : { model, reasoningEffort: effort }
}
