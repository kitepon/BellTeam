// execution/limit-wait.md: a save that can end a member's wait asks its held messages again at once; a still-limited one answers the wait again.
export function releaseHeldOnSave({ bots, settings, receipts }) {
  const saved = new Map()
  const compare = () => {
    for (const bot of bots.values()) {
      const runtime = JSON.stringify([bot.harness, bot.model, bot.reasoningEffort])
      const before = saved.get(bot.id)
      saved.set(bot.id, runtime)
      if (before !== undefined && before !== runtime) receipts.releaseRateLimitWait({ target: bot.id })
    }
  }
  compare()
  bots.watch?.(compare)
  const save = settings?.updateRateLimitFallback
  if (save) settings.updateRateLimitFallback = async (...args) => {
    const record = await save(...args)
    receipts.releaseRateLimitWait()
    return record
  }
}
