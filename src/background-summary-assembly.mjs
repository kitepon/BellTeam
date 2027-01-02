import { TeamBackgroundSummary } from './team-background-summary.mjs'
import { createBackgroundSummaryRunner } from './background-summary-runner.mjs'

// The parent retains authority and actual read completion; only the seven input fields cross IPC.
export function createTeamBackgroundSummary({ project, settings, models, conversation, notify, enabled, harnessCli = null, claudeSlot, userLanguage, openCode,
  // One runner for the parent's life: its worker pool keeps the warm CLI between summaries.
  run = createBackgroundSummaryRunner({ project, models, harnessCli, claudeSlot, userLanguage, openCode }) }) {
  return new TeamBackgroundSummary({
    configuration: () => settings.backgroundAgentConfiguration(),
    readInput: async (input, authority) => {
      if (authority.assertCurrent(input) === false) return null
      const assembly = conversation()
      const pending = assembly.run(authority.context.actor,
        () => assembly.facade.store.workInput(input), authority.context)
      let value
      try { value = await pending; await pending?.completion }
      catch (error) { await Promise.allSettled([pending?.completion]); throw error }
      return authority.assertCurrent(input) === false ? null : value
    },
    run, notify, enabled,
  })
}
