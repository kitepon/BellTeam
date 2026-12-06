export const WORKSPACE_PANEL_CSS = `
:root {
  color-scheme: light dark;
  --bg: #12131C; --panel: #1A1C28; --panel-alt: #232636; --border: #2E3147;
  --text: #EAE8F5; --muted: #9895B0; --accent: #8B7CF6; --accent-bg: rgba(139, 124, 246, 0.18);
  --on-accent: #fff; --inset: #0E0F17; --stage: #0A0B11; --caret: #fff; --scrim: rgba(0,0,0,0.65); --shadow: rgba(0,0,0,0.5);
  --green: #4ADE80; --red: #F87171; --yellow: #FBBF24;
  --danger-border: rgba(248,113,113,0.4); --warn-bg: rgba(251,191,36,0.16);
  --diff-add: rgba(74,222,128,0.16); --diff-del: rgba(248,113,113,0.16);
  --tok-kw: #F47A9C; --tok-str: #9AD7FF; --tok-com: #8A87A6; --tok-num: #B7A9FF;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #F4F3FA; --panel: #FFFFFF; --panel-alt: #F4F3FA; --border: #E3E1F0;
    --text: #1E1B2E; --muted: #6B6880; --accent: #6355E0; --accent-bg: rgba(99, 85, 224, 0.12);
    --on-accent: #fff; --inset: #FFFFFF; --stage: #E9E7F4; --caret: #1E1B2E; --scrim: rgba(30,27,46,0.35); --shadow: rgba(30,27,46,0.18);
    --green: #15803D; --red: #C62F3A; --yellow: #A16207;
    --danger-border: rgba(198,47,58,0.4); --warn-bg: rgba(161,98,7,0.12);
    --diff-add: rgba(21,128,61,0.12); --diff-del: rgba(198,47,58,0.12);
    --tok-kw: #B4235F; --tok-str: #0B6BB5; --tok-com: #7A7790; --tok-num: #5B3FD0;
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
.app { display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
.topbar { display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: var(--panel); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.brand { font-weight: 700; color: var(--accent); letter-spacing: 0.02em; margin-right: 4px; }
.mode-tabs { display: flex; gap: 4px; background: var(--inset); padding: 2px; max-width: 100%; overflow-x: auto; flex-shrink: 0; border-radius: 7px; border: 1px solid var(--border); }
.mode-tabs button { white-space: nowrap; border: none; background: transparent; padding: 4px 10px; border-radius: 5px; color: var(--muted); }
.mode-tabs button.active { background: var(--accent-bg); color: var(--accent); font-weight: 600; }
.spacer { flex: 1; }
.roots { display: flex; gap: 4px; align-items: center; overflow-x: auto; }
.roots button { padding: 2px 7px; font-size: 11px; color: var(--muted); }
.main { display: flex; flex: 1; min-height: 0; position: relative; }
.sidebar { width: 270px; background: var(--panel); border-right: 1px solid var(--border); display: flex; flex-direction: column; min-height: 0; }
.sidebar.hidden { display: none; }
.side-header { padding: 6px 8px; border-bottom: 1px solid var(--border); display: flex; gap: 4px; align-items: center; }
.path-input { flex: 1; font-family: var(--font-mono); font-size: 11px; min-width: 0; }
.tree { flex: 1; overflow-y: auto; padding: 4px 0; font-family: var(--font-mono); font-size: 12px; }
.tree-row { display: flex; align-items: center; gap: 6px; padding: 4px 10px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tree-row:hover { background: var(--panel-alt); }
.tree-row.active { background: var(--accent-bg); color: var(--accent); }
.workspace-body { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.room-members { display: flex; gap: 4px; overflow-x: auto; }
.room-members button.active { border-color: var(--accent); color: var(--accent); }
.open-tabs { display: flex; gap: 2px; background: var(--panel); border-bottom: 1px solid var(--border); overflow-x: auto; padding: 4px 6px 0; }
.tab-chip { display: flex; align-items: center; gap: 6px; padding: 5px 10px; background: var(--inset); border: 1px solid var(--border); border-bottom: none; border-radius: 6px 6px 0 0; cursor: pointer; font-family: var(--font-mono); font-size: 12px; color: var(--muted); white-space: nowrap; }
.tab-chip.active { background: var(--bg); color: var(--text); border-color: var(--accent); }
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
.md-preview { flex: 1; overflow: auto; padding: 20px 28px; line-height: 1.65; max-width: 960px; }
.browser-bar { display: flex; gap: 6px; padding: 6px 10px; background: var(--panel); border-bottom: 1px solid var(--border); align-items: center; flex-wrap: wrap; }
.browser-tabs { display: flex; gap: 4px; padding: 4px 10px; background: var(--inset); border-bottom: 1px solid var(--border); overflow-x: auto; align-items: center; }
.browser-stage { flex: 1; display: flex; align-items: center; justify-content: center; background: var(--stage); overflow: hidden; position: relative; }
.browser-canvas { max-width: 100%; max-height: 100%; border: 1px solid var(--border); cursor: crosshair; touch-action: none; }
.modal-backdrop { position: fixed; inset: 0; background: var(--scrim); display: none; align-items: flex-start; justify-content: center; padding-top: 8vh; z-index: 50; }
.modal-backdrop.open { display: flex; }
.modal { width: min(640px, 94vw); background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; box-shadow: 0 16px 48px var(--shadow); }
.modal-list { max-height: 55vh; overflow-y: auto; font-family: var(--font-mono); font-size: 12px; }
.modal-item { padding: 7px 12px; border-bottom: 1px solid var(--border); cursor: pointer; }
.modal-item:hover { background: var(--accent-bg); }
.toast { position: fixed; right: 14px; bottom: 14px; background: var(--panel-alt); border: 1px solid var(--accent); padding: 8px 14px; border-radius: 8px; display: none; z-index: 80; }
@media (max-width: 520px) {
  .brand { display: none; }
  .topbar { gap: 4px; padding: 4px 6px; }
  .mode-tabs button { padding: 4px 7px; }
}
@media (max-width: 820px) {
  .sidebar { position: absolute; z-index: 30; top: 0; bottom: 0; left: 0; width: 82vw; max-width: 310px; box-shadow: 8px 0 24px var(--shadow); }
  .diff-layout { flex-direction: column; }
  .diff-files { width: 100%; max-height: 140px; border-right: none; border-bottom: 1px solid var(--border); }
}
`

export function renderWorkspacePanelHtml({ initialBotId = '', initialPath = '', initialRoomId = '' } = {}) {
  const boot = JSON.stringify({ initialBotId: initialBotId || '', initialPath: initialPath || '', initialRoomId: initialRoomId || '' }).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <title>BellTeam Workspace</title>
  <link rel="stylesheet" href="/api/workspace/panel/styles.css" />
</head>
<body data-boot='${boot}'>
  <div class="app">
    <header class="topbar">
      <button id="toggleSidebarBtn" title="ファイルツリー表示切替">☰</button>
      <span class="brand">BellTeam Workspace</span>
      <select id="botSelect" title="対象Bot"></select>
      <div id="roomMembers" class="room-members" style="display:none"></div>
      <div class="mode-tabs">
        <button data-mode="editor" class="active">Editor</button>
        <button data-mode="diff">Git Diff</button>
        <button data-mode="preview">Preview</button>
        <button data-mode="browser">Live Browser</button>
      </div>
      <button id="quickOpenBtn" title="Cmd/Ctrl+P ファイルジャンプ">🔎 Jump (⌘P)</button>
      <button id="globalSearchBtn" title="ripgrep 全文検索">全文検索</button>
      <div class="spacer"></div>
      <div class="roots" id="quickRoots"></div>
    </header>

    <div class="main">
      <aside class="sidebar" id="sidebar">
        <div class="side-header">
          <input id="dirInput" class="path-input" placeholder="/srv/bellteam/bots/..." />
          <button id="goDirBtn">開く</button>
        </div>
        <div class="side-header">
          <button id="upDirBtn">↑ 上へ</button>
          <button id="newFileBtn">+ File</button>
          <button id="newFolderBtn">+ Dir</button>
          <button id="refreshTreeBtn">↻</button>
        </div>
        <div class="tree" id="fileTree"></div>
      </aside>

      <section class="workspace-body">
        <div class="open-tabs" id="openTabs"></div>
        <div class="banner hidden" id="conflictBanner">
          <span>⚠️ 他のプロセス（またはBot）がこのファイルを更新しました（409 FILE_MODIFIED）。</span>
          <button id="conflictReloadBtn">ディスク版を読み直す</button>
          <button id="conflictForceBtn" class="danger">自分の編集で強制上書き</button>
        </div>

        <div class="pane active" id="pane-editor">
          <div class="editor-toolbar">
            <span id="activeFilePath" style="font-family:var(--font-mono);color:var(--muted);">ファイルを選択してください</span>
            <div class="spacer"></div>
            <button id="openPreviewBtn">HTML/MD プレビュー</button>
            <button id="renameFileBtn">名前変更</button>
            <button id="deleteFileBtn" class="danger">削除</button>
            <button id="saveFileBtn" class="primary">保存 (⌘S)</button>
          </div>
          <div class="editor-wrap" id="editorWrap">
            <div class="gutter" id="lineGutter">1</div>
            <div class="code-stage" id="codeStage">
              <pre class="code-highlight" id="codeHighlight"></pre>
              <textarea class="code-input" id="codeInput" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea>
            </div>
          </div>
          <div id="imagePreviewBox" style="display:none;flex:1;align-items:center;justify-content:center;overflow:auto;padding:16px;"></div>
          <div class="instruct-bar">
            <span id="selectionBadge" style="font-family:var(--font-mono);font-size:11px;color:var(--accent);">行未選択（選択範囲をBotへ送信可）</span>
            <input id="instructInput" placeholder="選択行について対象Botへ直接修正・確認指示を送る..." />
            <button id="sendInstructBtn" class="primary">Botへ指示送信</button>
          </div>
        </div>

        <div class="pane" id="pane-diff">
          <div class="editor-toolbar">
            <span id="gitBranchLabel" style="font-family:var(--font-mono);">branch: -</span>
            <button id="diffLayoutBtn">表示切替: Side-by-Side / Unified</button>
            <button id="refreshDiffBtn">↻ Diff更新</button>
          </div>
          <div class="diff-layout">
            <div class="diff-files" id="diffFileList"></div>
            <div class="diff-view" id="diffContent"></div>
          </div>
        </div>

        <div class="pane" id="pane-preview">
          <div class="editor-toolbar">
            <span id="previewTargetLabel" style="font-family:var(--font-mono);color:var(--muted);">プレビュー対象未選択</span>
            <div class="spacer"></div>
            <button id="reloadPreviewBtn">↻ 再読込</button>
          </div>
          <iframe id="htmlSandboxFrame" class="preview-frame" sandbox="allow-scripts allow-downloads" referrerpolicy="no-referrer"></iframe>
          <div id="markdownPreviewBox" class="md-preview" style="display:none;"></div>
        </div>

        <div class="pane" id="pane-browser">
          <div class="browser-bar">
            <button id="openOwnerBrowserBtn" class="primary" title="プロファイル1(owner)を起動してGoogle等に直接ログイン">👤 オーナー用ブラウザ起動 (Login)</button>
            <select id="browserSessionSelect" title="稼働中ブラウザセッション"></select>
            <button id="navBackBtn">←</button>
            <button id="navForwardBtn">→</button>
            <button id="navReloadBtn">↻</button>
            <input id="browserUrlInput" style="flex:1;min-width:180px;font-family:var(--font-mono);" placeholder="https://accounts.google.com/ ..." />
            <button id="browserGoBtn">移動</button>
            <button id="handoffDoneBtn" title="Botへ操作完了を通知">引き継ぎ完了</button>
          </div>
          <div class="browser-tabs" id="browserSessionStrip" style="display:none;"></div>
          <div class="browser-tabs" id="browserTabStrip"></div>
          <div class="browser-stage">
            <canvas id="browserCanvas" class="browser-canvas" width="1280" height="800" tabindex="0"></canvas>
            <div id="browserEmptyHint" style="position:absolute;color:var(--muted);text-align:center;padding:16px;">
              「👤 オーナー用ブラウザ起動」を押すか、Botからの操作引き継ぎセッションを選択してください。
            </div>
          </div>
          <div class="instruct-bar">
            <span style="font-size:11px;color:var(--muted);">文字流し込み（iPhone IME / ペースト対応）:</span>
            <input id="browserInsertText" placeholder="ここに入力・ペーストして送信するとフォーカス要素へ直接入力されます" />
            <button id="browserSendTextBtn">文字送信</button>
            <button id="browserEnterKeyBtn">Enter</button>
          </div>
        </div>
      </section>
    </div>
  </div>

  <div class="modal-backdrop" id="searchModal">
    <div class="modal">
      <div class="side-header">
        <input id="modalSearchInput" style="flex:1;" placeholder="ファイル名または全文検索キーワード..." />
        <button id="closeModalBtn">閉じる</button>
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
