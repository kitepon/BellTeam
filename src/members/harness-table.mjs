// The one table of harness facts (docs/architecture/modules/members/harness-table.md). Data only and no import, so that any
// module archive can carry this one file.
const freeze = value => {
  if (value && typeof value === 'object') Object.values(value).forEach(freeze)
  return Object.freeze(value)
}
const file = (home, project = home) => ({ via: 'file', home, project })
const ACP_FORK = 'Aiterm forks only claude-code and codex-cli (aiterm-mcp src/core.ts FORK_UNSUPPORTED, ADR 0140)'
const NO_FAST = 'the machine launch takes no fast flag; a TUI launch keeps its own handling'
const NO_GOAL = 'the CLI has no goal'
const NO_CLI = 'a browser tab, no CLI'

// A field absent from `extra` has this value.
const row = extra => ({
  developerOnly: false, runsCli: true, cliName: null, screenApproval: false, asksApprovalsOverAcp: false,
  autoApproveAtLaunch: false, seatMcpAtLaunch: false, machineTakesFast: false, launchSet: null, mcpEntryFrom: null,
  maintenance: null, authCheckAfterMaintenance: false, terminalSeatSince: null, privateHomeOnTerminal: false, goal: false,
  background: true, probedByParent: false, logoutSinceAiterm: 'any', signInTerms: null, readyBySetting: null, authProviders: null,
  olderUsageRefusesId: false, extraAccounts: false, fork: false, clone: true, planMode: true, fallbackTarget: true, why: {},
  ...extra,
})

export const HARNESS_TABLE = freeze({
  claude: row({
    name: 'Claude', cliName: 'Claude Code', aiterm: { cli: 'claude-code', launch: 'claude-code', machine: 'claude-machine' }, protocol: 'claude',
    screenApproval: true, machineTakesFast: true, hooks: file('.claude/settings.json'), maintenance: 'claude', stdioMcpSince: 'any',
    goal: true, extraAccounts: true, fork: true,
  }),
  codex: row({
    name: 'Codex', cliName: 'Codex CLI', aiterm: { cli: 'codex-cli', launch: 'codex-cli', machine: 'codex-machine' }, protocol: 'codex',
    screenApproval: true, machineTakesFast: true, hooks: file('.codex/hooks.json'), maintenance: 'cli', authCheckAfterMaintenance: true,
    stdioMcpSince: '0.70.193', privateHomeOnTerminal: true, goal: true, fork: true,
  }),
  grok: row({
    name: 'Grok', cliName: 'Grok CLI', aiterm: { cli: 'grok-cli', launch: 'grok-cli', machine: 'grok-machine' }, protocol: 'acp',
    asksApprovalsOverAcp: true, seatMcpAtLaunch: true, hooks: file('.grok/hooks/', '.grok/hooks/bellteam-ratchet.json'), maintenance: 'cli',
    authCheckAfterMaintenance: true, stdioMcpSince: '0.70.193', goal: true, planMode: false,
    why: { fork: ACP_FORK, machineTakesFast: NO_FAST, planMode: 'Grok seats take no plan mode' },
  }),
  cursor: row({
    name: 'Cursor', cliName: 'Cursor CLI', aiterm: { cli: 'cursor-cli', launch: 'cursor-cli', machine: 'cursor-machine' }, protocol: 'acp',
    asksApprovalsOverAcp: true, machineTakesFast: true, hooks: file('.cursor/hooks.json'), maintenance: 'cli', stdioMcpSince: '0.70.193',
    why: { fork: ACP_FORK, goal: NO_GOAL },
  }),
  antigravity: row({
    name: 'Antigravity', aiterm: { cli: 'antigravity-cli', launch: 'antigravity-machine', machine: 'antigravity-machine' }, protocol: 'acp',
    autoApproveAtLaunch: true, seatMcpAtLaunch: true, hooks: file('.gemini/config/hooks.json', '.agents/hooks.json'), stdioMcpSince: '0.70.193',
    background: false, probedByParent: true,
    why: { fork: ACP_FORK, machineTakesFast: NO_FAST, goal: NO_GOAL, background: 'not offered (execution current-work.md)' },
  }),
  opencode: row({
    name: 'OpenCode', aiterm: { cli: 'opencode-machine', launch: 'opencode-machine', machine: 'opencode-machine' }, protocol: 'acp',
    asksApprovalsOverAcp: true, autoApproveAtLaunch: true, seatMcpAtLaunch: true, launchSet: 'openCodeFuel',
    hooks: { via: 'plugin', takes: 'claude' }, mcpEntryFrom: 'claude', stdioMcpSince: '0.70.207', terminalSeatSince: '0.70.210',
    probedByParent: true, logoutSinceAiterm: 'unreleased', signInTerms: 'auth.openCode.startTerms', readyBySetting: 'openCodeCredit',
    authProviders: ['google-ai-plan'], olderUsageRefusesId: true,
    why: { fork: ACP_FORK, machineTakesFast: NO_FAST, goal: 'a gap in Aiterm, not in OpenCode: no goal adapter yet',
      logoutSinceAiterm: 'aiterm-mcp 0.70.216 refuses logout for opencode-machine' },
  }),
  'gemini-web': row({
    name: 'Gemini Web', developerOnly: true, runsCli: false, aiterm: { cli: null, launch: null, machine: null }, protocol: null,
    hooks: null, stdioMcpSince: null, background: false, logoutSinceAiterm: null, fork: true, planMode: false, fallbackTarget: false,
    why: { machineTakesFast: NO_CLI, goal: NO_CLI, background: NO_CLI, planMode: NO_CLI, fallbackTarget: 'can only be the first fallback step' },
  }),
})
