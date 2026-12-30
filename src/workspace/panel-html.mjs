import { catalogFor, format, resolveLocale } from './i18n.mjs'

export const WORKSPACE_PANEL_CSS = `
:root {
  color-scheme: light dark;
  --bg: #14161F; --panel: #1C1F2B; --panel-alt: #242838; --border: #2B2F42;
  --text: #ECEEF5; --muted: #9EA3B8; --accent: #8A76F2; --accent-bg: rgba(138, 118, 242, 0.18);
  --on-accent: #fff; --inset: #101219; --stage: #0B0C12; --caret: #fff; --scrim: rgba(0,0,0,0.65); --shadow: rgba(0,0,0,0.5);
  --green: #3CCBB4; --red: #F87171; --yellow: #FBBF24;
  --danger-border: rgba(248,113,113,0.4); --warn-bg: rgba(251,191,36,0.16);
  --diff-add: rgba(60,203,180,0.16); --diff-del: rgba(248,113,113,0.16);
  --tok-kw: #F47A9C; --tok-str: #9AD7FF; --tok-com: #8A8FA8; --tok-num: #B7A9FF;
  --hero-a: #5B47C9; --hero-b: #7A67E4; --bd-violet-bg: rgba(138,118,242,0.22); --bd-violet: #B7A9FF; --bd-mint-bg: rgba(60,203,180,0.18); --bd-mint: #3CCBB4; --bd-warm-bg: rgba(255,143,76,0.18); --bd-warm: #FF9A5C;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #F8F8FB; --panel: #FFFFFF; --panel-alt: #F1F0F8; --border: #E6E3F0;
    --text: #21293D; --muted: #5C6175; --accent: #6147D4; --accent-bg: #E8E0FF;
    --on-accent: #fff; --inset: #FFFFFF; --stage: #ECEAF5; --caret: #21293D; --scrim: rgba(33,41,61,0.35); --shadow: rgba(33,41,61,0.18);
    --green: #1C7A69; --red: #C62F3A; --yellow: #A16207;
    --danger-border: rgba(198,47,58,0.4); --warn-bg: rgba(161,98,7,0.12);
    --diff-add: rgba(46,179,158,0.16); --diff-del: rgba(198,47,58,0.12);
    --hero-a: #6147D4; --hero-b: #7C63E6; --bd-violet-bg: #EEEAFF; --bd-violet: #6147D4; --bd-mint-bg: #E3F7F3; --bd-mint: #12695A; --bd-warm-bg: #FFF1E6; --bd-warm: #9A4210;
    --tok-kw: #B4235F; --tok-str: #0B6BB5; --tok-com: #666B80; --tok-num: #5B3FD0;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 13px; overflow: hidden; }
button, input, select, textarea { font: inherit; color: inherit; }
button { background: var(--panel-alt); border: 1px solid var(--border); border-radius: 6px; padding: 4px 10px; cursor: pointer; }
button:hover { border-color: var(--accent); }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); font-weight: 600; }
button.danger { color: var(--red); border-color: var(--danger-border); }
input, select, textarea { background: var(--inset); border: 1px solid var(--border); border-radius: 6px; padding: 5px 8px; }
input::placeholder, textarea::placeholder { color: var(--muted); opacity: 1; }
.app { display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
.spacer { flex: 1; }
.roots { display: flex; gap: 4px; align-items: center; overflow-x: auto; padding: 4px 8px; border-bottom: 1px solid var(--border); }
.roots button { padding: 2px 7px; font-size: 11px; color: var(--muted); }
.main { display: flex; flex: 1; min-height: 0; position: relative; }
.sidebar { width: 270px; background: var(--panel); border-right: 1px solid var(--border); display: flex; flex-direction: column; min-height: 0; }
.sidebar.hidden { display: none; }
.side-header { padding: 6px 8px; border-bottom: 1px solid var(--border); display: flex; gap: 4px; align-items: center; }
.tree { flex: 1; overflow-y: auto; padding: 4px 0; font-family: var(--font-mono); font-size: 12px; }
.tree-row { display: flex; align-items: center; gap: 6px; padding: 4px 10px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.change-dock { flex: 0 0 auto; max-height: 35%; display: flex; flex-direction: column; min-height: 0; border-top: 1px solid var(--border); background: var(--panel); }
.dock-head { display: flex; align-items: center; gap: 10px; width: 100%; border: none; border-radius: 0; background: var(--panel-alt); padding: 5px 10px; text-align: left; font-weight: 600; }
.dock-head #dockTitle { flex: 1; }
.dock-list { overflow-y: auto; min-height: 0; }
.change-dock.collapsed .dock-list { display: none; }
.dock-row { display: flex; align-items: center; gap: 8px; padding: 4px 10px; cursor: pointer; font-family: var(--font-mono); font-size: 12px; }
.dock-row:hover { background: var(--accent-bg); }
.dock-row .path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.st { display: inline-block; width: 16px; text-align: center; font-weight: 700; color: var(--muted); }
.st-M { color: var(--yellow); } .st-A, .st-\? { color: var(--green); } .st-D { color: var(--red); }
.cnt-add { color: var(--green); font-weight: 600; } .cnt-del { color: var(--red); font-weight: 600; }
.tree-row:hover { background: var(--panel-alt); }
.tree-row.active { background: var(--accent-bg); color: var(--bd-violet); }
.workspace-body { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.topbar { position: relative; display: flex; align-items: center; gap: 4px; height: 44px; padding: 2px 6px; background: var(--bg); border-bottom: 1px solid var(--border); }
.topbar > button { flex-shrink: 0; min-width: 36px; height: 40px; padding: 0 6px; }
#hostCloseBtn { flex-shrink: 0; min-width: 36px; height: 40px; display: inline-flex; align-items: center; justify-content: center; color: inherit; text-decoration: none; font-size: 20px; -webkit-touch-callout: none; }
.rail-right #hostCloseBtn { order: -1; width: 44px; }
.tab-strip { flex: 1; display: flex; gap: 4px; overflow-x: auto; min-width: 0; scrollbar-width: none; }
.tab-strip::-webkit-scrollbar { display: none; }
.tab-chip { display: flex; align-items: center; gap: 6px; height: 36px; padding: 0 6px 0 10px; border: 1px solid transparent; border-radius: 8px; cursor: pointer; font-size: 12px; color: var(--muted); white-space: nowrap; flex-shrink: 0; max-width: 180px; }
.tab-chip span.t { overflow: hidden; text-overflow: ellipsis; }
.tab-chip:hover { background: var(--panel-alt); }
.tab-chip.active { background: var(--panel); border-color: var(--border); color: var(--text); font-weight: 600; }
.tab-chip .x { padding: 0 4px; border-radius: 4px; }
.tab-chip .x:hover { background: var(--accent-bg); color: var(--bd-violet); }
.popover { position: absolute; right: 8px; top: 42px; z-index: 40; display: none; flex-direction: column; min-width: 190px; padding: 4px; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; box-shadow: 0 8px 24px var(--shadow); }
.popover.open { display: flex; }
.popover button { text-align: left; border: none; background: transparent; padding: 8px 10px; border-radius: 6px; }
.popover button:hover { background: var(--accent-bg); }
.pill { display: inline-flex; background: var(--panel-alt); border: 1px solid var(--border); border-radius: 999px; padding: 2px; }
.pill button { border: none; background: transparent; border-radius: 999px; padding: 2px 10px; color: var(--muted); }
.pill button.active { background: var(--accent-bg); color: var(--bd-violet); font-weight: 600; }
.more { position: relative; }
.more summary { cursor: pointer; list-style: none; padding: 2px 8px; border: 1px solid var(--border); border-radius: 6px; }
.more > div { position: absolute; right: 0; top: 28px; z-index: 40; display: flex; flex-direction: column; gap: 4px; padding: 6px; background: var(--panel); border: 1px solid var(--border); border-radius: 8px; box-shadow: 0 8px 24px var(--shadow); }
/* rail=right: the tab strip becomes a 52px column on the right edge; the toggle and + stay pinned, only the tabs scroll */
.app.rail-right { display: grid; grid-template-columns: minmax(0, 1fr) 52px; grid-template-rows: auto minmax(0, 1fr); }
.rail-right .topbar { grid-column: 2; grid-row: 1 / span 2; flex-direction: column; width: 52px; height: auto; padding: 6px 4px; border-bottom: none; border-left: 1px solid var(--border); }
.rail-right .topbar > button { width: 44px; }
@media (pointer: coarse) { .browser-bar button, .editor-toolbar button, .more summary { min-width: 44px; min-height: 44px; } }
/* iOS zooms the page when a focused field's text is under 16px, pushing the edge buttons off screen. */
@media (pointer: coarse) { input, select { font-size: 16px; } }
#homeBtn { display: inline-flex; align-items: center; justify-content: center; }
#homeBtn.active { background: var(--accent-bg); color: var(--bd-violet); border-color: var(--accent); }
.rail-right .tab-strip { flex-direction: column; overflow-x: hidden; overflow-y: auto; width: 100%; align-items: center; }
.rail-right .tab-chip { position: relative; flex-direction: column; justify-content: center; gap: 0; width: 44px; height: 44px; max-width: none; padding: 2px; border-radius: 10px; }
.rail-right .tab-chip .ic { display: block; font-size: 16px; line-height: 1; }
.rail-right .tab-chip span.t { display: block; max-width: 40px; font-size: 12px; line-height: 1.2; }
.rail-right .tab-chip .x { position: absolute; top: 0; right: 0; padding: 0 4px; font-size: 11px; line-height: 14px; }
.rail-right .popover { right: 56px; top: auto; bottom: 8px; }
.rail-right .main { grid-column: 1; grid-row: 2; }
.cur-dir { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.more .roots { flex-direction: column; align-items: stretch; border: none; padding: 4px 0 0; }
.more > div button { text-align: left; white-space: nowrap; }
.tab-chip .ic { font-size: 13px; line-height: 1; }
.welcome { margin: auto; width: 100%; max-width: 920px; padding: 16px 20px; text-align: center; overflow-y: auto; max-height: 100%; }
.hero { width: 56px; height: 56px; margin: 0 auto 10px; border-radius: 20px; display: flex; align-items: center; justify-content: center; color: #fff; background: linear-gradient(135deg, var(--hero-a), var(--hero-b)); box-shadow: 0 8px 20px var(--shadow); }
.welcome h1 { margin: 0 0 18px; font-size: 22px; }
.welcome-cards { display: grid; grid-template-columns: 1fr; gap: 12px; text-align: left; }
.welcome-card { display: flex; align-items: center; gap: 14px; padding: 16px; background: var(--panel); border: 1px solid var(--border); border-radius: 16px; box-shadow: 0 2px 8px var(--shadow); cursor: pointer; }
.welcome-card:hover { border-color: var(--accent); }
.welcome-card .badge { flex-shrink: 0; width: 44px; height: 44px; border-radius: 12px; display: flex; align-items: center; justify-content: center; }
.badge.violet { background: var(--bd-violet-bg); color: var(--bd-violet); }
.badge.mint { background: var(--bd-mint-bg); color: var(--bd-mint); }
.badge.warm { background: var(--bd-warm-bg); color: var(--bd-warm); }
.wc-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; text-align: left; align-items: flex-start; }
.wc-text strong { font-size: 15px; }
.wc-text span { color: var(--muted); font-size: 12px; line-height: 1.5; }
@media (min-width: 900px) { .welcome-cards { grid-template-columns: repeat(3, 1fr); } .welcome-card { flex-direction: column; align-items: flex-start; } }
.banner { padding: 8px 12px; background: var(--warn-bg); border-bottom: 1px solid var(--yellow); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.banner.hidden { display: none; }
.pane { flex: 1; display: none; flex-direction: column; min-height: 0; min-width: 0; }
.pane.active { display: flex; }
.editor-toolbar { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-bottom: 1px solid var(--border); background: var(--panel-alt); flex-wrap: wrap; }
.editor-wrap { flex: 1; display: flex; position: relative; min-height: 0; overflow: hidden; font-family: var(--font-mono); font-size: 13px; line-height: 1.5; }
.gutter { width: 48px; padding: 10px 6px; text-align: right; color: var(--muted); background: var(--panel); border-right: 1px solid var(--border); user-select: none; overflow: hidden; white-space: pre; }
.code-stage { flex: 1; position: relative; overflow: auto; }
.code-highlight, .code-input { margin: 0; padding: 10px 12px; font-family: var(--font-mono); font-size: 13px; line-height: 1.5; tab-size: 2; white-space: pre; min-height: 100%; width: 100%; border: none; outline: none; }
.code-highlight { pointer-events: none; position: absolute; inset: 0; color: var(--text); }
.code-input { position: relative; background: transparent; color: transparent; caret-color: var(--caret); resize: none; overflow: hidden; }
.tok-kw { color: var(--tok-kw); }
.tok-str { color: var(--tok-str); }
.tok-com { color: var(--tok-com); font-style: italic; }
.tok-num { color: var(--tok-num); }
.instruct-bar { display: flex; gap: 6px; padding: 6px 10px; background: var(--panel); border-top: 1px solid var(--border); align-items: center; flex-wrap: wrap; }
.instruct-bar input { flex: 1; min-width: 180px; }
.diff-layout { display: flex; flex: 1; min-height: 0; }
.diff-files { width: 240px; border-right: 1px solid var(--border); overflow-y: auto; background: var(--panel); }
.diff-view { flex: 1; overflow: auto; padding: 10px; font-family: var(--font-mono); font-size: 12px; }
.hunk-card { border: 1px solid var(--border); border-radius: 8px; margin-bottom: 12px; overflow: hidden; }
.hunk-head { display: flex; justify-content: space-between; align-items: center; background: var(--panel-alt); padding: 4px 10px; color: var(--muted); gap: 8px; flex-wrap: wrap; }
.diff-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
.diff-table td { padding: 1px 6px; white-space: pre-wrap; word-break: break-all; vertical-align: top; }
.diff-ln { width: 42px; color: var(--muted); text-align: right; user-select: none; border-right: 1px solid var(--border); }
.diff-add { background: var(--diff-add); }
.diff-del { background: var(--diff-del); }
.preview-frame { flex: 1; border: none; width: 100%; background: #fff; }
.svg-preview { flex: 1; align-items: center; justify-content: center; overflow: auto; padding: 16px; background-color: var(--stage); background-image: conic-gradient(var(--panel-alt) 25%, transparent 0 50%, var(--panel-alt) 0 75%, transparent 0); background-size: 20px 20px; }
.svg-preview img { max-width: 100%; max-height: 100%; object-fit: contain; background: transparent; }
.table-preview { flex: 1; flex-direction: column; min-height: 0; }
.table-wrap { flex: 1; overflow: auto; }
.table-note { padding: 6px 12px; font-size: 12px; color: var(--muted); background: var(--warn-bg); border-bottom: 1px solid var(--border); }
.data-table { border-collapse: separate; border-spacing: 0; font-family: var(--font-mono); font-size: 12px; white-space: nowrap; }
.data-table th { position: sticky; top: 0; z-index: 1; background: var(--panel); text-align: left; font-weight: 600; }
.data-table th, .data-table td { padding: 5px 12px; border-bottom: 1px solid var(--border); border-right: 1px solid var(--border); max-width: 360px; overflow: hidden; text-overflow: ellipsis; }
.data-table tbody tr:nth-child(even) td { background: var(--panel-alt); }
.md-preview { flex: 1; overflow: auto; padding: 20px 28px; line-height: 1.65; max-width: 960px; }
.browser-bar { display: flex; gap: 4px; height: 44px; padding: 0 4px; background: var(--panel); border-bottom: 1px solid var(--border); align-items: center; flex-wrap: nowrap; flex-shrink: 0; }
/* after the coarse-pointer 44px rule: this bar gives width to the address field instead */
.browser-bar > button, .browser-bar .more > summary { flex-shrink: 0; min-width: 36px; min-height: 40px; padding: 0 4px; }
.browser-bar .more > summary { display: flex; align-items: center; justify-content: center; }
.browser-bar .more > div { top: 100%; }
.url-field { flex: 1; min-width: 0; display: flex; align-items: center; height: 40px; background: var(--inset); border: 1px solid var(--border); border-radius: 8px; }
.url-field input { flex: 1; min-width: 0; font-family: var(--font-mono); border: none; background: transparent; }
.url-field button { flex-shrink: 0; min-width: 32px; height: 44px; min-height: 44px; padding: 0; border: none; background: transparent; }
#handoffDoneBtn { margin: 4px 6px; flex-shrink: 0; }
#textBarBtn { position: absolute; right: 8px; bottom: 8px; z-index: 3; min-width: 44px; min-height: 44px; box-shadow: 0 4px 12px var(--shadow); }
.browser-tabs:empty { display: none !important; }
#pane-browser .instruct-bar { flex-wrap: nowrap; padding: 4px 6px; }
#pane-browser .instruct-bar input { min-width: 0; }
#pane-browser .instruct-bar button { flex-shrink: 0; }
.browser-tabs { display: flex; gap: 4px; padding: 4px 10px; background: var(--inset); border-bottom: 1px solid var(--border); overflow-x: auto; align-items: center; }
.browser-stage { flex: 1; display: flex; align-items: center; justify-content: center; background: var(--stage); overflow: hidden; position: relative; }
.browser-conn { position: absolute; top: 8px; left: 50%; transform: translateX(-50%); z-index: 3; padding: 6px 12px; border-radius: 999px; background: var(--stage); color: var(--muted); border: 1px solid var(--muted); font-size: 12px; }
.browser-empty { position: absolute; display: flex; flex-direction: column; align-items: center; gap: 8px; max-width: 92%; padding: 16px; color: var(--muted); text-align: center; }
.be-title { color: var(--text); font-weight: 600; }
.be-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; }
.be-sub { font-size: 11px; }
.browser-tabs .chip-x { padding: 2px 6px; margin-left: -4px; flex-shrink: 0; }
.menu-row { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
.profile-note { font-size: 11px; color: var(--muted); white-space: normal; max-width: 240px; }
.dom-frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #fff; visibility: hidden; display: none; }
.browser-stage.dom-on .dom-frame { display: block; }
.browser-stage.dom-on .dom-frame.front { visibility: visible; }
.browser-stage.dom-on .browser-canvas, .browser-stage.dom-on .rtc-video { display: none; }
#renderPill { flex-shrink: 0; }
#renderPill button { padding: 1px 8px; font-size: 11px; white-space: nowrap; }
#renderPill button:disabled { opacity: 0.4; }
.rtc-video { display: none; background: #000; }
.browser-stage.rtc-on .rtc-video { display: block; }
.browser-stage.rtc-on #browserCanvas { display: none; }
.browser-canvas { max-width: 100%; max-height: 100%; border: 0; cursor: crosshair; touch-action: none; }
/* Key sink: unseen until an IME composes into it, then the unconfirmed text shows and the candidate window sits by it. */
#browserKeys { position: absolute; left: 8px; bottom: 8px; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; pointer-events: none; resize: none; overflow: hidden; font-size: 16px; }
#browserKeys.composing { width: min(420px, 90%); height: 2.2em; padding: 4px 8px; border: 1px solid var(--accent); border-radius: 8px; background: var(--panel); color: var(--text); opacity: 1; z-index: 3; }
.modal-backdrop { position: fixed; inset: 0; background: var(--scrim); display: none; align-items: flex-start; justify-content: center; padding-top: 8vh; z-index: 50; }
.modal-backdrop.open { display: flex; }
.modal { width: min(640px, 94vw); background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; box-shadow: 0 16px 48px var(--shadow); }
.modal-list { max-height: 55vh; overflow-y: auto; font-family: var(--font-mono); font-size: 12px; }
.modal-item { padding: 7px 12px; border-bottom: 1px solid var(--border); cursor: pointer; }
.modal-item:hover { background: var(--accent-bg); }
.toast { position: fixed; right: 14px; bottom: 14px; background: var(--panel-alt); border: 1px solid var(--accent); padding: 8px 14px; border-radius: 8px; display: none; z-index: 80; }
/* no tab open: the tree is the screen, full width */
.app.is-empty .sidebar:not(.hidden) { position: static; width: 100%; max-width: none; box-shadow: none; border-right: none; flex: 1; }
.app.is-empty .sidebar:not(.hidden) ~ .workspace-body { display: none; }
@media (max-width: 900px) { .hint-wide { display: none; } }
@media (max-width: 520px) {
  .topbar { gap: 4px; padding: 2px 6px; }
  .mode-tabs button { padding: 4px 7px; }
}
@media (max-width: 820px) {
  .sidebar { position: absolute; z-index: 30; top: 0; bottom: 0; left: 0; width: 82vw; max-width: 310px; box-shadow: 8px 0 24px var(--shadow); }
  .diff-layout { flex-direction: column; }
  .diff-files { width: 100%; max-height: 140px; border-right: none; border-bottom: 1px solid var(--border); }
}
`

const escHtml = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

export function renderWorkspacePanelHtml({ initialBotId = '', initialPath = '', initialLine = 0, initialRoomId = '', rail = '', tab = '', hostClose = false, acceptLanguage = '' } = {}) {
  const locale = resolveLocale(acceptLanguage)
  const catalog = catalogFor(locale)
  const t = (key, params) => escHtml(format(catalog[key] ?? key, params))
  // JSON escaped so it can sit in a single-quoted attribute and cannot close a tag.
  const i18n = JSON.stringify(catalog).replaceAll('&', '\\u0026').replaceAll('<', '\\u003c').replaceAll("'", '\\u0027')
  const boot = JSON.stringify({ initialBotId: initialBotId || '', initialPath: initialPath || '', initialLine: Number(initialLine) || 0, initialRoomId: initialRoomId || '', rail: rail === 'right' ? 'right' : '', tab: tab === 'browser' ? 'browser' : '' }).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BellTeam Workspace</title>
  <link rel="stylesheet" href="/api/workspace/panel/styles.css" />
</head>
<body data-boot='${boot}' data-i18n='${i18n}'>
  <div class="app${rail === 'right' ? ' rail-right' : ''}">
    <header class="topbar">
      <button id="toggleSidebarBtn" title="${t('topbar.fileTree')}" aria-label="${t('topbar.fileTree')}">≡</button>
      <button id="homeBtn" title="${t('topbar.home')}" aria-label="${t('topbar.home')}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/><path d="M10 19.5v-5h4v5"/></svg></button>
      <select id="botSelect" title="${t('topbar.targetBot')}" style="display:none"></select>
      <div class="tab-strip" id="openTabs"></div>
      <button id="addTabBtn" title="${t('topbar.addTab')}" aria-label="${t('topbar.addTab')}">+</button>
      <div class="popover" id="addMenu">
        <button data-add="pick">${t('add.pick')}</button>
        <button data-add="browser">${t('add.browser')}</button>
        <button data-add="diff">${t('add.diff')}</button>
      </div>${hostClose ? `
      <a id="hostCloseBtn" href="/api/workspace/panel/close" title="${t('search.close')}" aria-label="${t('search.close')}">×</a>` : ''}
    </header>

    <div class="main">
      <aside class="sidebar hidden" id="sidebar">
        <div class="side-header">
          <button id="upDirBtn" title="${t('tree.up')}" aria-label="${t('tree.up')}">←</button>
          <span id="curDirName" class="cur-dir"></span>
          <button id="refreshTreeBtn" title="${t('tree.refresh')}" aria-label="${t('tree.refresh')}">↻</button>
          <details class="more" id="sideMore"><summary aria-label="${t('tree.newFile')} / ${t('tree.newFolder')} / ${t('tree.quickOpen')}">…</summary><div>
            <button id="newFileBtn">${t('tree.newFile')}</button>
            <button id="newFolderBtn">${t('tree.newFolder')}</button>
            <button id="quickOpenBtn" title="Cmd/Ctrl+P">${t('tree.quickOpen')}</button>
            <button id="globalSearchBtn">${t('tree.globalSearch')}</button>
            <div class="roots" id="quickRoots"></div>
          </div></details>
        </div>
        <div class="tree" id="fileTree"></div>
      </aside>

      <section class="workspace-body">
        <div class="banner hidden" id="conflictBanner">
          <span>${t('conflict.message')}</span>
          <button id="conflictReloadBtn">${t('conflict.reload')}</button>
          <button id="conflictForceBtn" class="danger">${t('conflict.force')}</button>
        </div>

        <div class="pane" id="pane-editor">
          <div class="editor-toolbar">
            <span id="activeFilePath" style="font-family:var(--font-mono);color:var(--muted);">${t('editor.noFile')}</span>
            <div class="spacer"></div>
            <div class="pill" data-htmlpill style="display:none"><button data-view="preview">${t('editor.preview')}</button><button data-view="code">${t('editor.code')}</button></div>
            <button id="saveFileBtn" class="primary">${t('editor.save')}</button>
            <details class="more"><summary aria-label="${t('editor.rename')} / ${t('editor.delete')}">⋯</summary><div><button id="renameFileBtn">${t('editor.rename')}</button><button id="deleteFileBtn" class="danger">${t('editor.delete')}</button></div></details>
          </div>
          <div class="editor-wrap" id="editorWrap">
            <div class="gutter" id="lineGutter">1</div>
            <div class="code-stage" id="codeStage">
              <pre class="code-highlight" id="codeHighlight"></pre>
              <textarea class="code-input" id="codeInput" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea>
            </div>
          </div>
          <div id="imagePreviewBox" style="display:none;flex:1;align-items:center;justify-content:center;overflow:auto;padding:16px;"></div>
          <div class="instruct-bar" id="instructBar" style="display:none">
            <span id="selectionBadge" style="font-family:var(--font-mono);font-size:11px;color:var(--accent);">${t('selection.hint')}</span>
            <input id="instructInput" placeholder="${t('instruct.placeholder')}" />
            <button id="sendInstructBtn" class="primary">${t('instruct.send')}</button>
          </div>
        </div>

        <div class="pane active" id="pane-empty">
          <div class="welcome">
            <div class="hero"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18M8 9v11"/></svg></div>
            <h1>${t('welcome.title')}</h1>
            <div class="welcome-cards">
          <button class="welcome-card" data-welcome="files"><span class="badge violet"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg></span><span class="wc-text"><strong>${t('welcome.filesTitle')}</strong><span>${t('welcome.filesSub')}</span></span></button>
          <button class="welcome-card" data-welcome="browser"><span class="badge mint"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/></svg></span><span class="wc-text"><strong>${t('welcome.browserTitle')}</strong><span>${t('welcome.browserSub')}</span></span></button>
          <button class="welcome-card" data-welcome="diff"><span class="badge warm"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M6.5 9h2M7.5 8v2M15.5 15h2"/></svg></span><span class="wc-text"><strong>Diff</strong><span>${t('welcome.diffSub')}</span></span></button>
            </div>
          </div>
        </div>

        <div class="pane" id="pane-diff">
          <div class="editor-toolbar">
            <span id="gitBranchLabel" style="font-family:var(--font-mono);">branch: -</span>
            <button id="diffLayoutBtn">${t('diff.layout')}</button>
            <button id="refreshDiffBtn">${t('diff.refresh')}</button>
          </div>
          <div class="diff-layout">
            <div class="diff-files" id="diffFileList"></div>
            <div class="diff-view" id="diffContent"></div>
          </div>
        </div>

        <div class="pane" id="pane-preview">
          <div class="editor-toolbar">
            <span id="previewTargetLabel" style="font-family:var(--font-mono);color:var(--muted);">${t('preview.noTarget')}</span>
            <div class="spacer"></div>
            <div class="pill" data-htmlpill><button data-view="preview">${t('editor.preview')}</button><button data-view="code">${t('editor.code')}</button></div>
            <button id="reloadPreviewBtn" title="${t('browser.reload')}" aria-label="${t('browser.reload')}">↻</button>
          </div>
          <iframe id="htmlSandboxFrame" class="preview-frame" sandbox="allow-scripts allow-downloads" referrerpolicy="no-referrer"></iframe>
          <div id="markdownPreviewBox" class="md-preview" style="display:none;"></div>
          <div id="svgPreviewBox" class="svg-preview" style="display:none;"></div>
          <div id="tablePreviewBox" class="table-preview" style="display:none;"></div>
          <iframe id="pdfFrame" class="preview-frame" style="display:none;" referrerpolicy="no-referrer" title="PDF"></iframe>
        </div>

        <div class="pane" id="pane-browser">
          <div class="browser-bar">
            <button id="navBackBtn" title="${t('browser.back')}" aria-label="${t('browser.back')}">←</button>
            <button id="navForwardBtn" title="${t('browser.forward')}" aria-label="${t('browser.forward')}">→</button>
            <div class="url-field">
              <input id="browserUrlInput" type="url" inputmode="url" placeholder="https://..." aria-label="${t('browser.urlLabel')}" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off" />
              <button id="navReloadBtn" title="${t('browser.reload')}" aria-label="${t('browser.reload')}">↻</button>
              <button id="browserGoBtn" title="${t('browser.go')}" aria-label="${t('browser.go')}">⏎</button>
            </div>
            <details class="more"><summary aria-label="${t('browser.open')} / ${t('profile.label')}">…</summary><div>
              <div class="pill" id="renderPill" title="${t('browser.renderMode')}"><button data-rm="dom">DOM</button><button data-rm="video" id="rmVideoBtn">${t('browser.video')}</button></div>
              <select id="browserSessionSelect" title="${t('browser.sessionTitle')}"></select>
              <label class="menu-row">${t('profile.label')}<select class="profile-select" title="${t('profile.selectTitle')}"></select></label>
              <span class="profile-note"></span>
              <button id="openOwnerBrowserBtn" data-open="url" title="${t('browser.openWithProfileTitle')}">${t('browser.open')}</button>
              <button data-open="google" title="${t('browser.googleTitle')}">${t('browser.googleLogin')}</button>
              <button id="textBarToggle" disabled>${t('browser.sendText')}</button>
              <button id="closeBrowserSessionBtn" class="danger" disabled>${t('browser.closeSession')}</button>
            </div></details>
          </div>
          <button id="handoffDoneBtn" class="primary" title="${t('browser.handoffTitle')}" style="display:none">${t('browser.handoffDone')}</button>
          <div class="browser-tabs" id="browserSessionStrip" style="display:none;"></div>
          <div class="browser-tabs" id="browserTabStrip"></div>
          <div class="browser-stage">
            <iframe id="domFrameA" class="dom-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" title="DOM mirror"></iframe>
            <iframe id="domFrameB" class="dom-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" title="DOM mirror"></iframe>
            <canvas id="browserCanvas" class="browser-canvas" width="1280" height="800" tabindex="0"></canvas>
            <video id="rtcVideo" class="browser-canvas rtc-video" autoplay playsinline muted tabindex="0"></video>
            <textarea id="browserKeys" rows="1" tabindex="-1" aria-label="${t('browser.insertLabel')}" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" writingsuggestions="false"></textarea>
            <button id="textBarBtn" style="display:none">${t('browser.sendText')}</button>
            <div id="browserConnStatus" class="browser-conn" role="status" aria-live="polite" style="display:none"></div>
            <div id="browserEmptyHint" class="browser-empty">
              <div class="be-title">${t('browser.emptyTitle')}</div>
              <label class="menu-row">${t('profile.label')}<select class="profile-select" title="${t('profile.selectTitle')}"></select></label>
              <div class="profile-note"></div>
              <div class="be-actions"><button class="primary" data-open="google">${t('browser.googleLogin')}</button><button data-open="url">${t('browser.open')}</button></div>
              <div class="be-sub">${t('browser.emptySub')}</div>
            </div>
          </div>
          <div class="instruct-bar" id="textBar" style="display:none">
            <span class="hint-wide" style="font-size:11px;color:var(--muted);">${t('browser.insertLabel')}</span>
            <input id="browserInsertText" placeholder="${t('browser.insertPlaceholder')}" aria-label="${t('browser.insertLabel')}" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off" />
            <button id="browserSendTextBtn">${t('browser.sendText')}</button>
            <button id="browserEnterKeyBtn">Enter</button>
            <button id="textBarClose" title="${t('search.close')}" aria-label="${t('search.close')}">×</button>
          </div>
        </div>
        <div class="change-dock" id="changeDock" style="display:none">
          <button class="dock-head" id="dockHead" title="${t('dock.toggle')}"><span id="dockTitle">${t('dock.title', { n: 0 })}</span><span id="dockSum"></span><span class="dock-caret" id="dockCaret">▾</span></button>
          <div class="dock-list" id="dockList"></div>
        </div>
      </section>
    </div>
  </div>

  <div class="modal-backdrop" id="searchModal">
    <div class="modal">
      <div class="side-header">
        <input id="modalSearchInput" style="flex:1;" placeholder="${t('search.placeholder')}" />
        <button id="closeModalBtn">${t('search.close')}</button>
      </div>
      <div class="modal-list" id="modalResults"></div>
    </div>
  </div>

  <div class="toast" id="toast"></div>
  <script type="module" src="/api/workspace/panel/app.js"></script>
</body>
</html>
`
}
