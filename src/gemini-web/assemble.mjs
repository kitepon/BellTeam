// Assembly: the one place the real backends meet the driver (README §2). execution (Kilo) receives the port this returns.
import { createDriver } from './driver.mjs'
import { createGeminiPage } from './gemini-page.mjs'
import { createMcpBackend } from './mcp-backend.mjs'
import { createSeatFs } from './seat-fs.mjs'
import { createGeminiWebSeatPort } from './seat-port.mjs'
import { createSessionStore } from './session-store.mjs'
import { createToolHub, fsBackend } from './tool-hub.mjs'
import { createUserToolBackends } from './user-tools.mjs'

// geminiTab = browser-gemini-tab facade; launchContext(botId) = members' 4-layer start text; projectRoot(botId) = /srv/bellteam/bots/<id>.
export function createGeminiWebSeat({ geminiTab, launchContext, projectRoot, internalPort, callBridgeEnabled = false, diagramIssue, summary, semaphore, mcpBackend = createMcpBackend, loginPollMs = 3000, userTools = createUserToolBackends }) {
  let port
  const store = createSessionStore(projectRoot)
  const hubFor = async (botId, mode) => {
    const base = `http://127.0.0.1:${internalPort}`
    const mcps = [mcpBackend({ url: `${base}/mcp`, headers: { 'X-Bellteam-Seat': botId } }),
      ...(callBridgeEnabled ? [mcpBackend({ url: `${base}/mcp/call-bridge`, headers: { 'X-Call-Bridge-Caller-Id': botId } })] : [])]
    await Promise.all(mcps.map(backend => backend.init()))
    // A user tool that cannot start is left out; the seat keeps every other tool.
    const users = (await Promise.all(userTools().map(backend => backend.init().then(() => backend, () => null)))).filter(Boolean)
    const fs = createSeatFs({ cwd: projectRoot(botId), mode, diagramIssue })
    return { hub: createToolHub([...mcps, ...users, fsBackend(fs)]), close: async () => { await Promise.all([...mcps, ...users].map(backend => backend.close?.())) } }
  }
  const driver = createDriver({
    store, hubFor, summary, semaphore,
    acquire: async botId => { const { cdp } = await geminiTab.acquire({ botId }); return createGeminiPage({ cdp, onLoginDone: () => port.loginDone(botId) }) },
  })
  port = createGeminiWebSeatPort({ driver, instructions: launchContext, requestLogin: ({ botId }) => geminiTab.requestOwnerLogin({ botId }),
    waitLogin: async botId => {
      const { cdp } = await geminiTab.acquire({ botId })
      const page = createGeminiPage({ cdp })
      while (await page.loginRequired()) await new Promise(resolve => setTimeout(resolve, loginPollMs))
    } })
  return port
}
