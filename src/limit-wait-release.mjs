// execution/limit-wait.md: a save that can end a member's wait asks its held messages again at once; a still-limited one answers the wait again.
// execution/harness-accounts.md: the same saves have execution review the turns a limit cut off.
export function releaseHeldOnSave({ bots, settings, receipts, reviewCutTurns = () => {} }) {
  const review = botIds => Promise.resolve().then(() => reviewCutTurns(botIds)).catch(error => console.error(error))
  const saved = new Map()
  const compare = () => {
    for (const bot of bots.values()) {
      const runtime = JSON.stringify([bot.harness, bot.model, bot.reasoningEffort])
      const before = saved.get(bot.id)
      saved.set(bot.id, runtime)
      if (before === undefined || before === runtime) continue
      receipts.releaseRateLimitWait({ target: bot.id })
      review([bot.id])
    }
  }
  compare()
  bots.watch?.(compare)
  const save = settings?.updateRateLimitFallback
  if (save) settings.updateRateLimitFallback = async (...args) => {
    const record = await save(...args)
    receipts.releaseRateLimitWait()
    review()
    return record
  }
}
