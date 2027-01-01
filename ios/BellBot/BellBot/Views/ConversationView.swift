import EnrichedMarkdown
import PhotosUI
import UniformTypeIdentifiers
import SwiftUI
import UIKit

// 読直しメソッドの分岐だけを表す。HTTP GETの実試行・成功は示さない。
enum ConversationLoadCallResult: String {
    case skippedSceneInactive = "skipped_scene_inactive"
    case skippedAwaitingSend = "skipped_awaiting_send"
    case joinedReaderReturned = "joined_reader_returned"
    case startedReaderReturned = "started_reader_returned"
}

struct SendFailureReconcileObservation {
    enum Decision: String {
        case skippedAppInactive = "skipped_app_inactive"
        case skippedKnownResult = "skipped_known_result"
        case calledLoad = "called_load"
    }

    let decision: Decision
    let loadResult: ConversationLoadCallResult?

    var log: String {
        "send_reconcile_decision=\(decision.rawValue)"
            + "\nsend_reconcile_load_calls=\(loadResult == nil ? 0 : 1)"
            + "\nsend_reconcile_load_result=\(loadResult?.rawValue ?? "not_called")"
    }

    @MainActor
    static func observe(error: Error, appActive: Bool,
                        load: () async -> ConversationLoadCallResult) async -> Self {
        guard appActive else { return Self(decision: .skippedAppInactive, loadResult: nil) }
        guard BellAPIError.operationResultUnconfirmed(error) else {
            return Self(decision: .skippedKnownResult, loadResult: nil)
        }
        return Self(decision: .calledLoad, loadResult: await load())
    }
}

/// While the workspace is open in the iPad/Mac right pane the navigation bar is hidden (it left an empty band above the
/// workspace), and the conversation column draws these controls in its own header.
struct PaneBar {
    /// Non-nil only where the member list is collapsed (iPad wide workspace).
    var showSidebar: (() -> Void)?
    var closeWorkspace: () -> Void
}

struct ConversationView: View {
    let target: ChatTarget
    var onOpenWorkspace: ((String?) -> Void)? = nil
    var paneBar: PaneBar? = nil

    var body: some View {
        ConversationContent(target: target, onOpenWorkspace: onOpenWorkspace, paneBar: paneBar).id(target)
    }
}

private struct ConversationContent: View {
    let target: ChatTarget

    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var timeline = ConversationTimelineState()
    @State private var folded = FoldedRows()
    @StateObject private var composerSend = StateMachineRunner("composer-send.machine.json")
    private var awaitingSendResponse: Bool { composerSend.isIn("waiting") }
    @State private var queue: [QueueItem] = []
    @State private var hasMore = false
    @State private var loading = true
    @State private var loadingOlder = false
    /// 最初の頁を読めた時の世代。控えの頁（`rememberPage`）を書く時に使う。
    @State private var loadedGeneration: Int?
    /// 過去の頁を読めた回数。一覧が、頁が描く行をほとんど増やさなかった時にも先読みの判定をやり直すための印（a471-fill-drawn）。
    @State private var olderPagesRead = 0
    @State private var reader = ReadCoordinator()
    @State private var olderTask: Task<Void, Never>?
    @State private var stoppingBotID: String?
    @State private var stopNotice: StopNotice?
    /// The last send's failure. Separate from errorText, which a successful reload clears.
    @State private var sendError: String?
    private var draft: String {
        get { store.draft(for: target).text }
        nonmutating set { store.draft(for: target).setTextExternally(newValue) }
    }
    @State private var choosingFile = false
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var visibleAttachments: [PendingImage] = []
    @State private var visibleFiles: [PendingFile] = []
    @State private var choosingPhotos = false
    private var files: [PendingFile] {
        get { visibleFiles }
        nonmutating set {
            store.draft(for: target).files = newValue
            visibleFiles = newValue
        }
    }
    private var attachments: [PendingImage] {
        get { visibleAttachments }
        nonmutating set {
            store.draft(for: target).attachments = newValue
            visibleAttachments = newValue
        }
    }
    @State private var selectedTargets: Set<String> = []
    @State private var roomMode: RoomSendMode = .standard
    /// 1:1 only: nil = all, "main", or a clone id (clone-chat.md).
    @State private var seatTab: String?
    /// 返信の相手。送信で空にし、送信が確認できなかった時は戻す。
    @State private var replyingTo: ReplyReference?
    @State private var forwarding: TimelineMessage?
    @State private var jumpRequest = ConversationJump(id: nil, revision: 0)
    /// 引用した部分を元の行で光らせる指示。数秒で外し、行が作り直されても再び光らせない。
    @State private var jumpHighlight: (id: String, highlight: MarkdownHighlight)?
    @State private var errorText: String?
    @State private var initialLoadFailed = false
    /// Consecutive failed reads; the read task keyed on it re-reads after a capped wait until one works.
    @State private var loadFailures = 0
    #if !targetEnvironment(macCatalyst)
    @State private var showingDetail = false
    #endif
    @State private var exportDocument: ConversationDocument?
    @State private var showingExport = false
    @State private var exporting = false
    @State private var isAtBottom = true
    @State private var hasUnreadMessages = false
    @State private var scrollToBottomRevision = 0
    @State private var cards = ConversationCardStates()
    @State private var presentedSheet: ConversationSheet?
    @State private var workspacePath: WorkspaceRequest?
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// Set by the iPad/Mac host: the workspace opens in its right pane (DesktopInspector) instead of a sheet.
    var onOpenWorkspace: ((String?) -> Void)? = nil
    var paneBar: PaneBar? = nil
    @State private var presentedGallery: ConversationGallery?
    @AppStorage(ConversationOpening.storageKey) private var opening = ConversationOpening.rise

    private var messages: [TimelineMessage] { folded(timeline, inRoom: target.isRoom) }
    private var clones: [CloneRef] { target.isRoom ? [] : bot?.clones ?? [] }
    /// Rows carry the speaker header in a room, and in a 1:1 chat that has clones.
    private var showsSender: Bool { target.isRoom || !clones.isEmpty || seatTab != nil || messages.contains(where: \.hasOwnClone) }

    private func historyPath(_ query: String) -> String { target.path + "/messages?" + query + CloneChat.query(seatTab) }

    private var bot: Bot? { store.bots.first { $0.id == target.id } }
    private var room: Room? { store.rooms.first { $0.id == target.id } }
    private var title: String { target.isRoom ? (room?.name ?? String(localized: "ルーム")) : (bot?.displayName ?? String(localized: "メンバー")) }
    private var avatar: String { target.isRoom ? (room?.displayAvatar(bots: store.bots) ?? "") : (bot?.avatar ?? "") }
    private var accent: Color { target.isRoom ? BellTheme.violet : AvatarTone.accent(for: bot) }
    private var appIsActive: Bool { UIApplication.shared.applicationState == .active }

    private var openWorkspacePath: (String) -> Void {
        { if hosted { onOpenWorkspace?($0) } else { workspacePath = WorkspaceRequest(path: $0) } }
    }
    // Regular width under the desktop host: the host's right pane shows the workspace; elsewhere (iPhone) a sheet does.
    private var hosted: Bool { sizeClass == .regular && onOpenWorkspace != nil }

    var body: some View { chat }

    private var chat: some View {
        let botsByID: [String: Bot] = target.isRoom
            ? Dictionary(store.bots.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            : [:]
        let messagesByID = Dictionary(messages.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let selectedBot = bot
        let roomBotIDs = target.isRoom
            ? Set(room?.memberIds ?? []).union(messages.compactMap { $0.author?.id })
            : []
        let rowContext = (target.isRoom ? store.bots.filter { roomBotIDs.contains($0.id) } : [selectedBot].compactMap { $0 })
            .map(ConversationRowContext.init)
        return ZStack {
            if loading && messages.isEmpty {
                ProgressView().padding(.top, 90)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            } else if messages.isEmpty && queue.isEmpty {
                Group { if initialLoadFailed { failedConversation } else { emptyConversation } }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            } else {
                ConversationList(messages: messages, messagesRevision: timeline.revision, isRoom: showsSender, queue: queue, rowContext: rowContext,
                                 hasMore: hasMore, loading: loading, loadingOlder: loadingOlder, olderPagesRead: olderPagesRead,
                                 bottomInset: 18 + (hasAttachments ? attachmentStripHeight : 0),
                                 opening: opening, scrollToBottomRevision: scrollToBottomRevision, jump: jumpRequest,
                                 onLoadOlder: { olderTask = Task { await loadOlder() } },
                                 onRefresh: { await load() },
                                 onAtBottomChange: { atBottom in
                                     isAtBottom = atBottom
                                     if atBottom { hasUnreadMessages = false }
                                 }) { row in
                    Group {
                        switch row {
                        case .message(let id):
                            if let message = messagesByID[id] {
                                timelineRow(message, selectedBot: selectedBot, botsByID: botsByID)
                            }
                        case .queue:
                            queueStrip
                        }
                    }
                    .environmentObject(store)
                    // Rows live in UIHostingConfiguration cells, which do not inherit the environment: without this no path is linkified (build 241).
                    .environment(\.openWorkspacePath, openWorkspacePath)
                }
                .id(seatTab)
            }
        }
        .overlay(alignment: .top) {
            if loadingOlder { ProgressView().padding(.top, 12) }
        }
        // 過去を読んでいる間は、新着が無くても最新へ戻れるようにする。文字なしの小さな丸を入力欄の上の右下に浮かべ、本文を隠す面積を最小にする。
        .overlay(alignment: .bottomTrailing) {
            if hasUnreadMessages || (!isAtBottom && !loading) {
                Button {
                    hasUnreadMessages = false
                    scrollToBottomRevision += 1
                } label: {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(BellTheme.violet)
                        .frame(width: 34, height: 34)
                        .background(.regularMaterial, in: Circle())
                        .overlay(Circle().strokeBorder(BellTheme.line))
                        .shadow(color: .black.opacity(0.12), radius: 3, y: 1)
                }
                .buttonStyle(.plain)
                .padding(.trailing, 10).padding(.bottom, 8)
                .accessibilityLabel(hasUnreadMessages ? "新着メッセージ" : "最新へ")
                .accessibilityIdentifier("scroll-to-latest")
            }
        }
        .onChange(of: store.eventRevision) { _, _ in
            if appIsActive { Task { await load() } }
        }
        .onReceive(store.conversationChanges) { changedTarget in
            if changedTarget == target && appIsActive { Task { await load() } }
        }
        .environment(\.openWorkspacePath, openWorkspacePath)
        .sheet(item: $workspacePath) { request in
            WorkspacePanelView(botId: target.isRoom ? nil : target.id, roomId: target.isRoom ? target.id : nil, path: request.path)
                .environmentObject(store)
        }
        .sheet(item: $presentedSheet) { sheet in
            switch sheet {
            case .peer(let message):
                PeerMessageSheet(message: message, api: store.api)
            case .secret(let request, let state):
                SecretInputSheet(request: request) { state.result = $0 }
                    .environmentObject(store)
            }
        }
        .sheet(item: $forwarding) { message in
            ForwardSheet(message: message, source: target,
                         senderName: message.isOutgoing ? String(localized: "あなた") : (message.sender?.title ?? bot?.displayName ?? title))
                .environmentObject(store)
        }
        .fullScreenCover(item: $presentedGallery) { gallery in
            MessageImageGallery(paths: gallery.paths, api: store.api)
        }
        // 背景をZStackの子にすると、iPad横画面では入力欄もキーボードの安全領域へ広がる。
        .background { BellBackground() }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        // The header line: the nav bar is too narrow for the reason, so it sits right under it and may wrap.
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if let paneBar { paneHeader(paneBar) }
                if !target.isRoom, let line = bot?.seatLaunch?.line {
                    SeatLaunchLine(text: line, size: BellTheme.listDetailFontSize + 1, lines: 3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16).padding(.vertical, 6)
                        .background(.regularMaterial)
                    if let bot { SeatAuthenticationButton(seatLaunch: bot.seatLaunch, harness: bot.harness).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.bottom, 6).background(.regularMaterial) }
                }
                if !target.isRoom, let line = bot?.limitWait?.line {
                    SeatLaunchLine(text: line, size: BellTheme.listDetailFontSize + 1, lines: 3, color: BellTheme.warning, identifier: "limit-wait-line")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16).padding(.vertical, 6)
                        .background(.regularMaterial)
                }
                if case .bot(let id) = target { SeatApprovalsStrip(botId: id, model: store.seatApprovals) }
                if !clones.isEmpty { cloneTabs }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(paneBar == nil ? .visible : .hidden, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                titleBadge
            }
            if !hosted {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { workspacePath = WorkspaceRequest(path: nil) } label: { Image(systemName: "macwindow") }
                        .accessibilityLabel("ワークスペース")
                        .accessibilityIdentifier("conversation-workspace")
                }
            }
            ToolbarItem(placement: .topBarTrailing) { exportButton }
            #if !targetEnvironment(macCatalyst)
            ToolbarItem(placement: .topBarTrailing) { detailButton }
            #endif
        }
        #if !targetEnvironment(macCatalyst)
        .sheet(isPresented: $showingDetail) {
            ConversationDetailView(target: target)
                .environmentObject(store)
                .presentationDetents([.medium, .large])
        }
        #endif
        .fileExporter(isPresented: $showingExport, document: exportDocument, contentType: .json,
                      defaultFilename: "BellTeam-\(target.id)") { result in
            if case .failure(let error) = result { errorText = error.localizedDescription }
        }
        .task(id: scenePhase) { if scenePhase == .active { await load() } }
        .task(id: loadFailures) {
            guard loadFailures > 0 else { return }
            try? await Task.sleep(for: .seconds(min(30, 1 << min(loadFailures, 5))))
            if !Task.isCancelled { await load() }
        }
        .onChange(of: scenePhase) { _, next in
            if next != .active {
                reader.task?.cancel()
                reader.task = nil
                reader.again = false
                reader.generation += 1
                olderTask?.cancel()
                loading = false
                loadingOlder = false
            }
        }
        .onAppear {
            visibleAttachments = store.draft(for: target).attachments
            visibleFiles = store.draft(for: target).files
            selectedTargets = store.draft(for: target).selectedTargets
            roomMode = store.draft(for: target).roomMode
            pruneCloneTargets()
            BellNotifications.shared.visibleConversation = target
        }
        .onChange(of: clones) { _, next in
            let kept = CloneChat.tab(seatTab, clones: next)
            if kept != seatTab { select(tab: kept) }
        }
        .onChange(of: target.isRoom ? store.bots.compactMap(\.clones) : []) { _, _ in pruneCloneTargets() }
        .onChange(of: selectedTargets) { _, next in store.draft(for: target).selectedTargets = next }
        .onChange(of: roomMode) { _, next in store.draft(for: target).roomMode = next }
        .onDisappear {
            reader.task?.cancel()
            reader.task = nil
            reader.again = false
            reader.generation += 1
            olderTask?.cancel()
            rememberPage()
            if BellNotifications.shared.visibleConversation == target { BellNotifications.shared.visibleConversation = nil }
        }
        .fileImporter(isPresented: $choosingFile, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            do { try attachPickedFiles(result.get()) }
            catch { errorText = String(localized: "ファイルを読み込めませんでした。") }
        }
        #if !targetEnvironment(macCatalyst)
        .photosPicker(isPresented: $choosingPhotos, selection: $selectedPhotos, matching: .images)
        #endif
        .dropDestination(for: URL.self) { urls, _ in
            do { try attachPickedFiles(urls); return !urls.isEmpty }
            catch { errorText = String(localized: "ファイルを読み込めませんでした。"); return false }
        }
        .onChange(of: selectedPhotos) { _, items in
            guard !items.isEmpty else { return }
            Task { await loadPhotos(items) }
        }
    }

    private func timelineRow(_ message: TimelineMessage, selectedBot: Bot?, botsByID: [String: Bot]) -> some View {
        // Before anything draws or quotes the row: a clone is named in the app's language.
        let message = message.namingClones { id in id == "user" ? store.owner?.name : store.bots.first { $0.id == id }?.name }  // botsByID is empty in a 1:1
        let senderBot = (message.author?.id).flatMap { botsByID[$0] }
        // 本席の最後の言葉（bubble: true）は普通の受信の吹き出し。rowのmessageは先頭1行なので全文に差し替える。
        let bubbleText = message.machineEvent.flatMap { $0.isBubble ? message.replacingText($0.text) : nil }
        // 返信・引用・転送の元は全文の行（id は me-<seq>-<part> のまま）。
        let source = bubbleText ?? message
        // machine-stream.md「Thinking is drawn as a bubble」：中身のある thinking の行は答えと同じ受信の吹き出しで、全文を薄い斜体で出す。操作はコピーだけ（isQuotable/isForwardableは偽）。
        let thinkingText = message.machineEvent.flatMap { $0.isThinking && $0.display == "show" && $0.request == nil && !$0.text.isEmpty ? message.replacingText($0.text) : nil }
        return Group {
            if let request = message.secretRequest {
                let state = cards.secretState(for: message.id)
                SecretRequestCard(request: request, state: state) { presentedSheet = .secret(request, state) }
            } else if let question = message.ownerQuestion {
                OwnerQuestionCard(question: question, state: cards.questionState(for: message.id))
            } else if let event = message.machineEvent, !event.isBubble, thinkingText == nil {
                MachineEventRow(message: message, event: event, state: event.request.map { cards.machineState(for: $0.requestId) },
                                fold: event.display == "fold" ? cards.foldState(for: message.id) : nil,
                                live: isLiveToolGroup(message, event: event, member: target.isRoom ? (event.attached.last ?? message).logOwnerID.flatMap { botsByID[$0] } : selectedBot))
            } else {
                MessageRow(message: bubbleText ?? thinkingText ?? message, isRoom: showsSender, bot: selectedBot,
                           senderBot: target.isRoom || !showsSender ? senderBot : selectedBot, directLog: !target.isRoom, api: store.api, thinking: thinkingText != nil,
                           onOpenSender: { id in
                               if store.bots.contains(where: { $0.id == id }) {
                                   store.openConversation(.bot(id))
                               }
                           },
                           onReply: message.isQuotable ? { startReply(to: source, senderBot: senderBot) } : nil,
                           onForward: message.isForwardable ? { forwarding = source } : nil,
                           onQuote: message.isQuotable ? { startReply(to: source, senderBot: senderBot, selection: $0) } : nil,
                           highlight: jumpHighlight?.id == message.id ? jumpHighlight?.highlight : nil,
                           onJump: { reply in Task { await jump(to: reply) } },
                           onOpenPeer: { presentedSheet = .peer(message) },
                           onOpenImages: { presentedGallery = ConversationGallery(paths: $0) })
                    .equatable()
            }
        }
    }

    /// The group that ends the working member's loaded history (the same label rule in a direct chat and a room).
    private func isLiveToolGroup(_ message: TimelineMessage, event: MachineEvent, member: Bot?) -> Bool {
        event.display == "fold" && member?.isWorking == true && timeline.receivedMessages.endsLog(message, inRoom: target.isRoom)
    }

    private func startReply(to message: TimelineMessage, senderBot: Bot?, selection: String? = nil) {
        let name = message.isOutgoing ? String(localized: "あなた") : (message.sender?.title ?? senderBot?.displayName ?? title)
        replyingTo = ReplyReference(quoting: message, senderName: name, selection: selection)
    }

    /// 引用の元へ飛ぶ。読込済みに無ければ、見つかるか履歴の先頭に着くまで過去を読む。
    private func jump(to reply: ReplyReference) async {
        let id = reply.id
        while !messages.contains(where: { $0.id == id }) {
            guard hasMore, let oldest = messages.first?.id else { break }
            await loadOlder()
            if messages.first?.id == oldest { break }
        }
        guard messages.contains(where: { $0.id == id }) else {
            errorText = String(localized: "元のメッセージは見つかりません。")
            return
        }
        let revision = jumpRequest.revision + 1
        let marksPart = reply.part && !reply.text.isEmpty
        jumpHighlight = marksPart ? (id, MarkdownHighlight(text: reply.text, fromUTF16: reply.rangeStart ?? 0, token: revision)) : nil
        jumpRequest = ConversationJump(id: id, revision: revision, flashesBubble: !marksPart)
        if marksPart {
            try? await Task.sleep(for: .seconds(4))
            if jumpRequest.revision == revision { jumpHighlight = nil }
        }
    }

    private func exportConversation() async {
        exporting = true
        defer { exporting = false }
        do {
            let kind = target.isRoom ? "rooms" : "bots"
            exportDocument = ConversationDocument(data: try await store.api.exportConversation("/api/\(kind)/\(target.id)/export"))
            showingExport = true
        } catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: target.path + "/messages", method: "GET", observation: .read(error, retainedData: !messages.isEmpty))
        }
    }

    private var emptyConversation: some View {
        VStack(spacing: 13) {
            AvatarView(name: title, avatar: avatar, color: accent, size: 72, isRoom: target.isRoom)
            Text("\(title)と話しましょう")
                .font(.headline)
                .foregroundStyle(BellTheme.ink)
            Text("最初のメッセージを送ってみてね。")
                .font(.subheadline)
                .foregroundStyle(BellTheme.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 100)
    }

    private var failedConversation: some View {
        ContentUnavailableView {
            Label("会話を読み込めませんでした", systemImage: "wifi.exclamationmark")
        } description: {
            Text("再読み込みしてください。")
        } actions: {
            Button("再読み込み") { Task { _ = await load() } }
        }
        .padding(.top, 60)
    }

    @ViewBuilder private var queueStrip: some View {
        let displayItems = QueueItem.displayItems(queue)
        if !target.isRoom {
            directWorkingLine(displayItems)
        } else {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(displayItems) { item in
                HStack(spacing: 9) {
                    ProgressView().controlSize(.mini)
                    Text("\(item.botName ?? title) · \(item.status == "queued" ? "送信待ち" : item.workingLabel)")
                        .font(BellTheme.messageHelperFont.weight(.medium))
                    Spacer()
                    if target.isRoom, isStopRow(item, in: displayItems), let id = item.botId {
                        Button(stoppingBotID == id ? "停止中…" : "止める") {
                            Task { await stopBot(id, name: item.botName ?? title) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(stoppingBotID != nil)
                        .accessibilityLabel("\(item.botName ?? title)の今の動作を止める")
                        .accessibilityIdentifier("stop-bot-\(id)")
                    }
                }
            }
        }
        .foregroundStyle(BellTheme.violet)
        .padding(14)
        .frame(maxWidth: .infinity)
        .background(BellTheme.violetLight.opacity(0.65), in: RoundedRectangle(cornerRadius: 16))
        }
    }

    /// Direct chat: one small left-aligned line, the server's workingWord with only the trailing dots changing.
    private func directWorkingLine(_ items: [QueueItem]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(items) { item in
                if item.status == "queued" {
                    Text("送信待ち")
                } else {
                    WorkingWordLine(word: item.workingWord ?? String(localized: "処理中"))
                }
            }
        }
        .font(.caption)
        .foregroundStyle(BellTheme.muted)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 4)
        .accessibilityIdentifier("working-word-line")
    }

    private func isStopRow(_ item: QueueItem, in displayItems: [QueueItem]) -> Bool {
        guard let id = item.botId, ["running", "queued"].contains(item.status) else { return false }
        guard target.isRoom, room?.memberIds.contains(id) == true else { return false }
        return displayItems.first {
            $0.botId == id && ["running", "queued"].contains($0.status)
        }?.id == item.id
    }

    private var currentBotCanStop: Bool {
        guard case .bot(let id) = target else { return false }
        return queue.contains { $0.botId == id && ["running", "queued"].contains($0.status) }
    }

    private func stopNoticeView(_ notice: StopNotice) -> some View {
        Text(notice.message)
            .font(BellTheme.messageHelperFont)
            .foregroundStyle(notice.isError ? BellTheme.danger : BellTheme.violet)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(BellTheme.violetLight.opacity(0.65), in: RoundedRectangle(cornerRadius: 16))
    }

    private func stopBot(_ id: String, name: String) async {
        guard stoppingBotID == nil else { return }
        stoppingBotID = id
        stopNotice = nil
        defer { stoppingBotID = nil }
        do {
            let outcome = try await store.api.stopBot(id)
            stopNotice = outcome == .sent ? .sent : .confirmed(name)
            await load()
            await store.refreshFromView(origin: .conversationStop)
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            stopNotice = error is CancellationError || BellAPIError.operationResultUnconfirmed(error)
                ? .unconfirmed : .failed(error.localizedDescription)
            store.api.diagnostics.report(error, path: "/api/bots/\(id)/stop", method: "POST", observation: .write)
            await load()
        }
    }

    private enum StopNotice {
        case sent
        case confirmed(String)
        case unconfirmed
        case failed(String)

        var message: String {
            switch self {
            case .sent: String(localized: "停止操作を送りました。会話は続けられます。")
            case .confirmed(let name): String(localized: "\(name)は今、処理を実行していません。同じ会話で新しい依頼を続けられます。")
            case .unconfirmed: String(localized: "停止操作の結果を確認できませんでした。状況を確認してから操作してください。")
            case .failed(let reason): reason
            }
        }

        var isError: Bool {
            switch self {
            case .sent, .confirmed: false
            case .unconfirmed, .failed: true
            }
        }
    }

    private var titleBadge: some View {
        HStack(spacing: 10) {
            AvatarView(name: title, avatar: avatar, color: accent, size: 34, isRoom: target.isRoom)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.system(size: BellTheme.listNameFontSize + 2, weight: .bold, design: .rounded))
                        .foregroundStyle(BellTheme.ink)
                        .lineLimit(1)
                    if bot?.fastMode == true { BotFastModeBadge() }
                }
                Text(target.isRoom ? "\(room?.memberIds.count ?? 0)人のルーム" : (bot?.online == true ? "オンライン" : "オフライン"))
                    .font(.system(size: BellTheme.listDetailFontSize))
                    .foregroundStyle(BellTheme.muted)
            }
        }
    }

    private var exportButton: some View {
        Button { Task { await exportConversation() } } label: { Image(systemName: "square.and.arrow.up") }
            .accessibilityLabel("会話を書き出す")
            .accessibilityIdentifier("conversation-export")
            .disabled(exporting)
    }

    #if !targetEnvironment(macCatalyst)
    private var detailButton: some View {
        Button { showingDetail = true } label: { Image(systemName: "ellipsis.circle") }
            .accessibilityLabel("詳細")
            .accessibilityIdentifier("conversation-detail")
    }
    #endif

    private func paneHeader(_ bar: PaneBar) -> some View {
        HStack(spacing: 14) {
            if let showSidebar = bar.showSidebar {
                Button(action: showSidebar) { Image(systemName: "sidebar.left") }
                    .accessibilityLabel("メンバー一覧")
                    .accessibilityIdentifier("conversation-sidebar")
            }
            titleBadge
            Spacer(minLength: 0)
            Button(action: bar.closeWorkspace) { Image(systemName: "macwindow") }
                .accessibilityLabel("ワークスペース")
                .accessibilityIdentifier("conversation-workspace")
            exportButton
            #if !targetEnvironment(macCatalyst)
            detailButton
            #endif
        }
        .buttonStyle(.borderless)
        .font(.title3)
        .padding(.horizontal, 16).padding(.vertical, 6)
        .background(.regularMaterial)
    }

    private var composer: some View {
        VStack(spacing: 8) {
            if let room { targetPicker(room) }
            if let replyingTo { replyBar(replyingTo) }
            ConversationInput(draft: store.draft(for: target),
                              placeholder: bot.map { String(localized: "\($0.displayName)にメッセージを入力…") } ?? String(localized: "メッセージを入力…"),
                              sending: awaitingSendResponse, hasAttachments: hasAttachments,
                              onSend: { Task { await send() } },
                              canStop: currentBotCanStop, stopping: stoppingBotID != nil,
                              onStop: { if case .bot(let id) = target { Task { await stopBot(id, name: title) } } },
                              onPasteImages: { attachments.append(contentsOf: $0) },
                              onPasteFailure: { errorText = $0 }) {
                #if targetEnvironment(macCatalyst)
                Button { choosingFile = true } label: {
                    Image(systemName: "paperclip").font(.system(size: 20))
                        .foregroundStyle(BellTheme.violet)
                        .frame(width: 40, height: 40)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "ファイルを添付"))
                .help(String(localized: "ファイルを添付。ここへドロップ、入力欄へ画像を貼り付けもできます"))
                #else
                Menu {
                    Button { choosingPhotos = true } label: { Label("写真", systemImage: "photo") }
                    Button { choosingFile = true } label: { Label("ファイル", systemImage: "doc") }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 20, weight: .medium))
                        .foregroundStyle(BellTheme.violet)
                        .frame(width: 40, height: 40)
                }
                .accessibilityLabel("添付")
                #endif
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(BellTheme.canvas, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 24).strokeBorder(BellTheme.line))
            // Goal and saved settings sit directly under the input, so they stay inside the keyboard-aware composer.
            if case .bot(let id) = target { ChatGoalBar(botId: id) }
            if !target.isRoom, let bot {
                ChatSeatControlBar(bot: bot).id(store.conversationGeneration)
            }
        }
        .padding(.horizontal, 15)
        .padding(.top, 11)
        .padding(.bottom, 8)
        .background(.regularMaterial)
        // 失敗の案内と添付画像は入力欄の真上に重ねる。入力欄の高さを変えると、キーボード表示中は
        // 入力欄がキーボードの下へはみ出した（iPhone Simulator、iOS 26）。
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                if let stopNotice { stopNoticeView(stopNotice) }
                if let shown = sendError ?? errorText {
                    Text(shown)
                        .font(BellTheme.messageHelperFont)
                        .foregroundStyle(BellTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("send-error")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 15)
                        .padding(.vertical, 8)
                        .background(.regularMaterial)
                }
                if hasAttachments { attachmentStrip }
            }
            .alignmentGuide(.top) { $0[.bottom] }
        }
    }

    private func replyBar(_ reply: ReplyReference) -> some View {
        HStack(spacing: 10) {
            ReplyQuoteBar(accent: accent)
            VStack(alignment: .leading, spacing: 2) {
                Text("\(reply.senderName ?? "メンバー")への返信")
                    .font(.system(size: BellTheme.conversationLabelFontSize, weight: .bold))
                    .foregroundStyle(senderNameColor(accent))
                Text(reply.barText)
                    .font(BellTheme.messageHelperFont)
                    .foregroundStyle(BellTheme.muted)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            Button { replyingTo = nil } label: {
                Image(systemName: "xmark.circle.fill").foregroundStyle(BellTheme.muted)
            }
            .accessibilityLabel("返信をやめる")
            .accessibilityIdentifier("reply-cancel")
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("reply-bar")
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(Array(attachments.enumerated()), id: \.element.id) { index, attachment in
                    ZStack(alignment: .topTrailing) {
                        Image(uiImage: attachment.preview)
                            .resizable().scaledToFill()
                            .frame(width: 60, height: 60)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                        Button { attachments.removeAll { $0.id == attachment.id } } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.white, BellTheme.ink.opacity(0.75))
                        }
                        .accessibilityLabel("添付画像\(index + 1)を外す")
                        .offset(x: 6, y: -6)
                    }
                }
                ForEach(files) { file in
                    ZStack(alignment: .topTrailing) {
                        VStack(spacing: 4) {
                            Image(systemName: "doc").font(.system(size: 22))
                            Text(file.name).font(.caption2).lineLimit(2).multilineTextAlignment(.center)
                        }
                        .foregroundStyle(BellTheme.ink)
                        .frame(width: 60, height: 60)
                        .padding(2)
                        .background(BellTheme.canvas, in: RoundedRectangle(cornerRadius: 12))
                        Button { files.removeAll { $0.id == file.id } } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.white, BellTheme.ink.opacity(0.75))
                        }
                        .accessibilityLabel("添付ファイル\(file.name)を外す")
                        .offset(x: 6, y: -6)
                    }
                }
            }
            .padding(.horizontal, 15)
            .padding(.top, 14)
            .padding(.bottom, 8)
        }
        .frame(height: attachmentStripHeight)
        .background(.regularMaterial)
        .accessibilityIdentifier("attachment-previews")
    }

    private var cloneTabs: some View {
        VStack(alignment: .leading, spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    cloneTab(String(localized: "すべて"), tab: nil)
                    cloneTab(String(localized: "本体"), tab: "main")
                    ForEach(clones) { clone in cloneTab(clone.label, tab: clone.cloneId) }
                }
            }
            Text("送信先: \(clones.first { $0.cloneId == seatTab }?.label ?? String(localized: "本体"))")
                .font(.system(size: BellTheme.listDetailFontSize))
                .foregroundStyle(BellTheme.muted)
                .accessibilityIdentifier("clone-send-target")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16).padding(.vertical, 6)
        .background(.regularMaterial)
    }

    private func cloneTab(_ title: String, tab: String?) -> some View {
        Button { select(tab: tab) } label: {
            Text(verbatim: title)
                .font(.system(size: BellTheme.conversationLabelFontSize, weight: .semibold))
                .foregroundStyle(seatTab == tab ? Color.white : BellTheme.violetText)
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(seatTab == tab ? BellTheme.violet : BellTheme.violetLight.opacity(0.75), in: Capsule())
        }
        .buttonStyle(.plain)
        // A send in flight holds the history read, so the tab waits for its answer.
        .disabled(awaitingSendResponse)
        .accessibilityAddTraits(seatTab == tab ? .isSelected : [])
        .accessibilityIdentifier("clone-tab-\(tab ?? "all")")
    }

    /// The log is read again for the tab; what the old tab's reads bring back is dropped.
    private func select(tab: String?) {
        guard tab != seatTab else { return }
        reader.task?.cancel()
        reader.task = nil
        reader.again = false
        reader.generation += 1
        olderTask?.cancel()
        seatTab = tab
        timeline = ConversationTimelineState()
        hasMore = false
        loading = true
        loadingOlder = false
        hasUnreadMessages = false
        replyingTo = nil
        Task { await load() }
    }

    private func pruneCloneTargets() {
        guard target.isRoom, roomMode == .member else { return }
        let kept = CloneChat.targets(selectedTargets, clones: Dictionary(store.bots.map { ($0.id, $0.clones ?? []) }, uniquingKeysWith: { first, _ in first }))
        if kept != selectedTargets {
            selectedTargets = kept
            if kept.isEmpty { roomMode = .standard }
        }
    }

    private func toggleTarget(_ id: String) {
        if roomMode != .member { selectedTargets = [] }
        if selectedTargets.contains(id) { selectedTargets.remove(id) } else { selectedTargets.insert(id) }
        roomMode = selectedTargets.isEmpty ? .standard : .member
    }

    private func targetButton(_ id: String, _ title: String) -> some View {
        Button { toggleTarget(id) } label: {
            Label(title, systemImage: roomMode == .member && selectedTargets.contains(id) ? "checkmark.circle.fill" : "circle")
        }
        // Several members are ticked in a row; only a tap outside closes the menu.
        .menuActionDismissBehavior(.disabled)
    }

    private func targetPicker(_ room: Room) -> some View {
        Menu {
            Button(defaultLabel(room), systemImage: roomMode == .standard ? "checkmark" : "circle") { select(.standard) }
            Button("自動判定", systemImage: roomMode == .auto ? "checkmark" : "circle") { select(.auto) }
            Button("全員", systemImage: roomMode == .all ? "checkmark" : "circle") { select(.all) }
            Divider()
            ForEach(room.memberIds, id: \.self) { id in
                targetButton(id, memberName(id))
                ForEach(store.bots.first { $0.id == id }?.clones ?? []) { clone in
                    targetButton(CloneChat.address(id, clone.cloneId), memberName(CloneChat.address(id, clone.cloneId)))
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "paperplane")
                Text(targetLabel(room))
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold))
            }
            .font(.system(size: BellTheme.conversationLabelFontSize, weight: .semibold))
            .foregroundStyle(BellTheme.violet)
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(BellTheme.violetLight.opacity(0.75), in: Capsule())
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityIdentifier("room-recipient")
    }

    private func select(_ mode: RoomSendMode) {
        roomMode = mode
        selectedTargets = []
    }

    private func memberName(_ id: String?) -> String {
        guard let id else { return "" }
        let botId = CloneChat.botId(of: id)
        let bot = store.bots.first { $0.id == botId }
        let name = bot?.displayName ?? botId
        guard let clone = bot?.clones?.first(where: { CloneChat.address(botId, $0.cloneId) == id }) else { return name }
        return String(localized: "\(name)（\(clone.label)）")
    }

    private func defaultLabel(_ room: Room) -> String {
        String(localized: "デフォルト（\(memberName(room.defaultMemberId))）")
    }

    private func targetLabel(_ room: Room) -> String {
        switch roomMode {
        case .standard: return defaultLabel(room)
        case .auto: return String(localized: "自動判定")
        case .all: return String(localized: "全員")
        case .member:
            if selectedTargets.count == 1, let id = selectedTargets.first { return String(localized: "宛先: \(memberName(id))") }
            return String(localized: "宛先: \(selectedTargets.count)人")
        }
    }

    private let attachmentStripHeight: CGFloat = 82

    private var hasAttachments: Bool { !attachments.isEmpty || !files.isEmpty }

    private var canSend: Bool { !awaitingSendResponse && (store.draft(for: target).hasText || hasAttachments) }

    @discardableResult
    private func load() async -> ConversationLoadCallResult {
        guard scenePhase == .active else { return .skippedSceneInactive }
        guard !awaitingSendResponse else { return .skippedAwaitingSend }
        if let task = reader.task {
            reader.again = true
            await task.value
            return .joinedReaderReturned
        }
        reader.generation += 1
        let generation = reader.generation
        let task = Task {
            repeat {
                reader.again = false
                if timeline.receivedMessages.isEmpty { await loadInitial() } else { await refresh() }
                if reader.again { try? await Task.sleep(for: ConversationHistoryPage.repeatInterval) }
            } while reader.again && !Task.isCancelled && scenePhase == .active
            if reader.generation == generation { reader.task = nil }
        }
        reader.task = task
        await task.value
        return .startedReaderReturned
    }

    private func loadInitial() async {
        loading = true
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-window-state") {
            timeline.replaceReceived(PreviewMessages.statefulItems)
            hasMore = false
            loading = false
            scrollToBottomRevision += 1
            if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-window-state-updates") {
                for addition in PreviewMessages.statefulAdditions {
                    do { try await Task.sleep(for: .milliseconds(200)) }
                    catch { return }
                    timeline.appendReceived(addition)
                    if isAtBottom { scrollToBottomRevision += 1 }
                }
            }
            return
        }
        if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-updating-chat") {
            let performance = ProcessInfo.processInfo.arguments.contains("-bellbot-preview-performance-chat")
            let fixture = performance ? PreviewMessages.performanceItems : PreviewMessages.updatingItems
            let visibleCount = performance ? 97 : 7
            try? await Task.sleep(for: .milliseconds(350))
            timeline.replaceReceived(fixture)
            hasMore = false
            loading = false
            scrollToBottomRevision += 1
            for tick in 0..<100 {
                do { try await Task.sleep(for: .milliseconds(200)) }
                catch { return }
                timeline.replaceReceived(Array(fixture.prefix(visibleCount + tick % 4)))
                if tick.isMultiple(of: 4) { scrollToBottomRevision += 1 }
            }
            return
        }
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("-bellbot-preview") })
            && !ProcessInfo.processInfo.arguments.contains("-bellbot-preview-server") {
            timeline.replaceReceived(PreviewMessages.items(for: target))
            if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-stop") {
                queue = target.isRoom ? [
                    QueueItem(id: "preview-room-running", botId: "bot-one", botName: "ユキ",
                              status: "running", groupId: nil, message: nil),
                    QueueItem(id: "preview-room-queued", botId: "bot-three", botName: "ナギ",
                              status: "queued", groupId: nil, message: nil),
                ] : [
                    QueueItem(id: "preview-bot-running", botId: target.id, botName: title,
                              status: "running", groupId: nil, message: nil),
                ]
            } else { queue = [] }
            hasMore = false
            loading = false
            return
        }
        #endif
        // 前に開いた会話は、取得を待たず前回の頁を出す。
        // サインアウトや接続先の変更の後に届いた応答は、成功も失敗も反映しない。
        let generation = store.conversationGeneration
        let stale = { store.conversationGeneration != generation }
        let cached = seatTab == nil ? store.conversationPages[target] : nil
        if let cached {
            timeline.replaceReceived(cached.items)
            hasMore = cached.hasMore
        }
        do {
            // 処理待ち一覧の応答を待たず、本文を届いた時点で出す。
            async let waiting: QueueResponse = store.api.get(target.path + "/queue", timeout: ConversationHistoryPage.readTimeout)
            let result: ListResponse<TimelineMessage> = try await store.api.get(historyPath("limit=\(ConversationHistoryPage.firstPage)"), timeout: ConversationHistoryPage.readTimeout, conditional: true)
            try Task.checkCancellation()
            guard !stale(), !awaitingSendResponse else { loading = false; return }
            // 控えを出している時は、届いた頁で差し替えず、重なる所から後ろだけを足す（持っている行を消さない。古い側の残りは控えのまま）。
            // 一つも重ならない時（出ている間に頁より多く進んだ）だけ、頁へ入れ替える。
            if cached == nil || !timeline.mergeLatestPage(result.items) {
                timeline.replaceReceived(result.items)
                hasMore = result.hasMore
            }
            loadedGeneration = generation
            rememberPage()
            loading = false
            errorText = nil
            initialLoadFailed = false
            loadFailures = 0
            do {
                let queued = try await waiting
                try Task.checkCancellation()
                guard !stale() else { return }
                queue = queued.items
            } catch is CancellationError { return }
            catch let error where BellAPIError.isAuthenticationError(error) {
                if !stale() { store.requireLogin(for: error) }
            }
            catch {
                guard !stale() else { return }
                errorText = error.localizedDescription
                loadFailures += 1
                store.api.diagnostics.report(error, path: target.path + "/queue", method: "GET", observation: .read(error, retainedData: true))
            }
        } catch let error where BellAPIError.isAuthenticationError(error) {
            if !stale() { store.requireLogin(for: error) }
        } catch is CancellationError { return }
        catch {
            if stale() || awaitingSendResponse { loading = false; return }
            errorText = error.localizedDescription
            initialLoadFailed = true
            loadFailures += 1
            store.api.diagnostics.report(error, path: target.path + "/messages", method: "GET", observation: .read(error, retainedData: !messages.isEmpty))
        }
        loading = false
    }

    /// 開き直した時にすぐ出す控え。いま持っている最新の側を入れる。
    /// 最初に読んだ時の頁のままにすると、開き直すたびに過去だけが出て、頁が届いてから最新へ差し替わる（a471-iphone-flash-jump-177）。
    private func rememberPage() {
        guard let generation = loadedGeneration, seatTab == nil else { return }
        let held = timeline.receivedMessages
        guard !held.isEmpty else { return }
        let kept = Array(held.suffix(ConversationHistoryPage.firstPage))
        store.remember(ConversationPage(items: kept, hasMore: hasMore || held.count > kept.count, remainingBefore: 0),
                       for: target, generation: generation)
    }

    private func loadOlder() async {
        guard scenePhase == .active, hasMore, !loading, !loadingOlder, let oldest = messages.first else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            // before_at（持っている最古の行のat）で、本体は頁に入り得るカードだけを子へ渡せる（machine-stream.md「History pages of a long stream」）。
            let path = historyPath("limit=\(ConversationHistoryPage.pageSize)&before=\(ConversationHistoryPage.query(oldest.id))&before_at=\(ConversationHistoryPage.query(oldest.at))")
            let result: ListResponse<TimelineMessage> = try await store.api.get(path, timeout: ConversationHistoryPage.readTimeout)
            try Task.checkCancellation()
            hasMore = result.hasMore
            _ = timeline.prependReceived(result.items)
            olderPagesRead += 1
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: target.path + "/messages", method: "GET", observation: .read(error, retainedData: !messages.isEmpty))
        }
    }

    /// `next` is a copy of `timeline` taken in this same step. Every write of `timeline` draws the whole screen again, so an unchanged copy is dropped.
    private func write(_ next: ConversationTimelineState) {
        if next.revision != timeline.revision { timeline = next }
    }

    private func refresh() async {
        guard !loading, appIsActive, !awaitingSendResponse else { return }
        do {
            async let waiting: QueueResponse = store.api.get(target.path + "/queue", timeout: ConversationHistoryPage.readTimeout)
            let latestPath = historyPath("limit=\(timeline.receivedMessages.isEmpty ? ConversationHistoryPage.firstPage : ConversationHistoryPage.refreshPage)")
            if let lastId = timeline.receivedMessages.last?.id {
                let encodedId = lastId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? lastId
                async let latest: ListResponse<TimelineMessage> = store.api.get(latestPath, timeout: ConversationHistoryPage.readTimeout, conditional: true)
                async let after: ListResponse<TimelineMessage> = store.api.get(historyPath("after=\(encodedId)"), timeout: ConversationHistoryPage.readTimeout)
                let (page, additions, queued) = try await (latest, after, waiting)
                try Task.checkCancellation()
                guard !awaitingSendResponse else { return }
                var merged = timeline
                let newMessageCount = merged.mergeRefresh(latest: page.items, after: additions.items)
                write(merged)
                if queue != queued.items { queue = queued.items }
                if newMessageCount > 0 && !isAtBottom { hasUnreadMessages = true }
                // machine-stream.md "One read by id": the held unfinished rows the base reads did not return come in one read.
                let base = Set((page.items + additions.items).map(\.id))
                let unfinished = timeline.unfinishedIDs(excluding: base)
                var byPage = !unfinished.isEmpty
                if byPage, store.answersRowsByID {
                    let connection = store.eventConnectionRevision
                    let rows = await readUnfinishedRows(ids: unfinished) { ids in
                        try await store.api.get(historyPath(ids.map { "ids=" + ConversationHistoryPage.query($0) }.joined(separator: "&")),
                                                timeout: ConversationHistoryPage.readTimeout)
                    }
                    try Task.checkCancellation()
                    guard !awaitingSendResponse else { return }
                    if let rows {
                        // Replaced by id in the list as it is now; a row that did not come back stays, and nothing is inserted.
                        var replaced = timeline
                        _ = replaced.mergeRefresh(latest: rows, after: [])
                        write(replaced)
                        byPage = false
                    } else {
                        store.rowsByIDUnansweredOn = connection
                    }
                }
                guard byPage else { return finishRefresh() }
                // A server from before that read: one page per row. The re-read walks a copy and its pages reach `timeline` in one write after the last read.
                var walked = timeline
                var pages: [(rows: [TimelineMessage], before: String)] = []
                await rereadUnfinishedRows(base: base, timeline: { walked },
                                           upsert: { pages.append(($0, $1)); return walked.upsert($0, before: $1) }) { successor in
                    let path = historyPath("limit=\(ConversationHistoryPage.refreshPage)&before=\(ConversationHistoryPage.query(successor.id))&before_at=\(ConversationHistoryPage.query(successor.at))")
                    let older: ListResponse<TimelineMessage> = try await store.api.get(path, timeout: ConversationHistoryPage.readTimeout)
                    return older.items
                }
                var reread = timeline
                for page in pages { _ = reread.upsert(page.rows, before: page.before) }
                write(reread)
            } else {
                let page: ListResponse<TimelineMessage> = try await store.api.get(latestPath, timeout: ConversationHistoryPage.readTimeout, conditional: true)
                let queued = try await waiting
                try Task.checkCancellation()
                guard !awaitingSendResponse else { return }
                if queue != queued.items { queue = queued.items }
                timeline.replaceReceived(page.items)
                if hasMore != page.hasMore { hasMore = page.hasMore }
                scrollToBottomRevision += 1
            }
            finishRefresh()
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch is CancellationError { }
        catch {
            if awaitingSendResponse { return }
            errorText = error.localizedDescription
            if messages.isEmpty { initialLoadFailed = true }
            loadFailures += 1
            store.api.diagnostics.report(error, path: target.path + "/messages", method: "GET", observation: .read(error, retainedData: !messages.isEmpty))
        }
    }

    private func finishRefresh() {
        errorText = nil
        initialLoadFailed = false
        loadFailures = 0
    }

    private func restoreUnconfirmedSend(id: String, message: String, images: [PendingImage], files sentFiles: [PendingFile], reply: ReplyReference?) {
        timeline.rejectSend(id: id)
        if replyingTo == nil { replyingTo = reply }
        // 送信中に書き始めた続きは消さず、元の本文の後ろへ残す。
        draft = [message, draft].filter { !$0.isEmpty }.joined(separator: "\n")
        attachments = images + attachments
        files = sentFiles + files
    }

    // 押した本文は受付前から会話に表示する。応答のIDで正本と結び、同じ本文を二重に置かない。
    private func send() async {
        guard canSend else { return }
        BellKeyboard.dismissOnSubmit()
        let message = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let sent = attachments
        let sentFiles = files
        let route = target.isRoom ? RoomSendMode.request(roomMode, targets: selectedTargets) : (mode: nil, targets: nil)
        let cloneId = CloneChat.sendCloneId(seatTab, clones: clones)
        let pendingID = "local-pending-\(UUID().uuidString)"
        let reply = replyingTo
        draft = ""
        attachments = []
        files = []
        replyingTo = nil
        errorText = nil
        sendError = nil
        composerSend.take("SEND")
        timeline.beginSend(id: pendingID, body: message, imageCount: sent.count, fileNames: sentFiles.map(\.name), at: Date().ISO8601Format(), replyTo: reply)
        hasUnreadMessages = false
        scrollToBottomRevision += 1
        do { try await store.authorizeAIUse(target: target) }
        catch let error where BellAPIError.isAuthenticationError(error) {
            composerSend.take("FAILED")
            restoreUnconfirmedSend(id: pendingID, message: message, images: sent, files: sentFiles, reply: reply)
            store.requireLogin(for: error)
            return
        }
        catch {
            composerSend.take("FAILED")
            restoreUnconfirmedSend(id: pendingID, message: message, images: sent, files: sentFiles, reply: reply)
            sendError = error.localizedDescription
            if appIsActive { await load() }
            store.api.diagnostics.report(error, path: "/api/subscription", method: nil, observation: .read(error, retainedData: true))
            return
        }
        let body = SendMessageBody(
            message: message,
            images: sent.map { ImagePayload(mime: "image/jpeg", data: $0.data.base64EncodedString()) },
            files: sentFiles.isEmpty ? nil : sentFiles.map { FilePayload(name: $0.name, mime: $0.mime, data: $0.data.base64EncodedString()) },
            targets: route.targets,
            mode: route.mode,
            replyTo: reply?.id,
            cloneId: cloneId,
            replyQuote: reply?.selection.map(ReplyQuoteBody.init)
        )
        do {
            let acknowledgement = try await store.api.sendMessage(target.path + "/messages", body: body)
            let acceptedID = try acknowledgement.messageID(for: target)
            timeline.acceptSend(id: pendingID, serverID: acceptedID)
            composerSend.take("ACCEPTED")
            if appIsActive {
                await load()
                if appIsActive { await store.refreshFromView(origin: .conversationSend) }
            }
        } catch {
            composerSend.take("FAILED")
            restoreUnconfirmedSend(id: pendingID, message: message, images: sent, files: sentFiles, reply: reply)
            if !BellAPIError.isAuthenticationError(error) { sendError = BellAPIError.operationFailureMessage(error) }
            let reconcile = await SendFailureReconcileObservation.observe(error: error,
                appActive: appIsActive) { await load() }
            if BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            store.api.diagnostics.report(error, path: target.path + "/messages", method: "POST",
                                         observation: .write, diagnosticContext: reconcile.log)
        }
    }

    // 画像は従来どおりJPEGにそろえて画像として送り、それ以外は種類を問わずファイルとして送る。
    private func attachPickedFiles(_ urls: [URL]) throws {
        for url in urls {
            if UTType(filenameExtension: url.pathExtension)?.conforms(to: .image) == true {
                attachments.append(try PendingImage(fileURL: url))
            } else {
                files.append(try PendingFile(fileURL: url))
            }
        }
    }

    private func loadPhotos(_ items: [PhotosPickerItem]) async {
        defer { selectedPhotos = [] }
        do {
            for item in items {
                guard let data = try await item.loadTransferable(type: Data.self),
                      let image = PendingImage(data: data) else { throw BellAPIError.invalidResponse }
                attachments.append(image)
            }
        } catch {
            errorText = String(localized: "画像を読み込めませんでした。")
        }
    }
}

struct WorkspaceRequest: Identifiable, Equatable {
    let id = UUID()
    let path: String?
    /// Panel tab to open (e.g. "browser"); nil lets the server choose.
    var tab: String? = nil
}

enum ConversationSheet: Identifiable {
    case peer(TimelineMessage)
    case secret(SecretRequest, SecretRequestCardState)

    var id: String {
        switch self {
        case .peer(let message): "peer-\(message.id)"
        case .secret(let request, _): "secret-\(request.id)"
        }
    }
}

private final class ReadCoordinator {
    var task: Task<Void, Never>?
    var again = false
    var generation = 0
}

/// machine-stream.md「History pages of a long stream」。頁の大きさと先読みの規則（全アプリ共通の契約。実測で変えるのはこの数字だけ）。
enum ConversationHistoryPage {
    /// 開いた時に取る最新の行数（本体の上限。オーナー 2026-11-21「もう一回で読むのは1000とかにしろよ」）。
    static let firstPage = 1000
    /// 更新（SSE・引き下げ）で取る最新の行数。新着は after で取るので、既知の行の状態を直すだけの小さな頁。
    static let refreshPage = 10
    /// 過去の頁。
    static let pageSize = 1000
    /// A room read that gets no answer in this time is cut and retried on a new connection (BellAPI.load), instead of holding the reader for the default 60 s.
    static let readTimeout: TimeInterval = 15
    /// Pause between one read and the next one that events queued while it ran (state-and-sync.md eventRefreshInterval).
    static let repeatInterval: Duration = .seconds(1)
    /// 上へ読んでいる間、見ている行より上に残す描いた高さは max(1画面, 上向きの速度の2秒分)。行数では決めない（畳んだ行は低い）。
    static let stockScreens: CGFloat = 1
    static let stockSeconds: CGFloat = 2

    /// 上に残る描いた高さがこの量に満たなければ、次の過去の頁を頼む。
    static func needsOlder(pointsAbove: CGFloat, viewHeight: CGFloat, upwardSpeed: CGFloat) -> Bool {
        pointsAbove < max(stockScreens * viewHeight, stockSeconds * upwardSpeed)
    }

    /// クエリ値として送る文字列。ISO時刻の「+」「:」も含めて符号化する。
    static func query(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? value
    }
}

/// 行を配置から外しても会話が持ち続けるカードの状態。
private final class ConversationCardStates {
    private var secretStates: [String: SecretRequestCardState] = [:]
    private var questionStates: [String: OwnerQuestionCardState] = [:]
    private var machineStates: [String: MachineRequestCardState] = [:]
    private var foldStates: [String: MachineFoldState] = [:]

    func secretState(for id: String) -> SecretRequestCardState {
        if let state = secretStates[id] { return state }
        let state = SecretRequestCardState()
        secretStates[id] = state
        return state
    }

    func foldState(for id: String) -> MachineFoldState {
        if let state = foldStates[id] { return state }
        let state = MachineFoldState()
        foldStates[id] = state
        return state
    }

    func machineState(for requestID: String) -> MachineRequestCardState {
        if let state = machineStates[requestID] { return state }
        let state = MachineRequestCardState()
        machineStates[requestID] = state
        return state
    }

    func questionState(for id: String) -> OwnerQuestionCardState {
        if let state = questionStates[id] { return state }
        let state = OwnerQuestionCardState()
        questionStates[id] = state
        return state
    }
}

/// 吹き出しの右下の小さな3つ：返信・転送・コピー（a301）。動作が無い行（受付前の仮行・カード）はその項目を出さない。
private struct BubbleActions: View {
    let id: String
    let text: String?
    let onReply: (() -> Void)?
    let onForward: (() -> Void)?
    @State private var copied = false

    static func shows(text: String?, onReply: (() -> Void)?, onForward: (() -> Void)?) -> Bool {
        onReply != nil || onForward != nil || text?.isEmpty == false
    }

    var body: some View {
        HStack(spacing: 2) {
            if let onReply { icon("arrowshape.turn.up.left", String(localized: "返信"), "message-reply-\(id)", onReply) }
            if let onForward { icon("square.and.arrow.up", String(localized: "転送"), "message-forward-\(id)", onForward) }
            if let text, !text.isEmpty {
                icon(copied ? "checkmark" : "doc.on.doc", copied ? String(localized: "コピーしました") : String(localized: "コピー"), "message-copy-\(id)") {
                    UIPasteboard.general.string = text
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(2)); copied = false }
                }
            }
        }
    }

    private func icon(_ name: String, _ label: String, _ identifier: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: name)
                .font(.system(size: 13))
                .foregroundStyle(BellTheme.muted)
                .frame(width: 26, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }
}

/// 吹き出し（画像だけの行は画像）の下に、右端をそろえて3つのアイコンを並べる（overlayで重ねると一覧の高さ計算が乱れ、過去へ引くと位置が飛ぶ）。
private struct ActionsOverlay: ViewModifier {
    let enabled: Bool
    let outgoing: Bool
    let id: String
    let text: String?
    let onReply: (() -> Void)?
    let onForward: (() -> Void)?

    @ViewBuilder func body(content: Content) -> some View {
        if enabled {
            VStack(alignment: .trailing, spacing: 2) {
                content.frame(minWidth: 84, alignment: outgoing ? .trailing : .leading)
                BubbleActions(id: id, text: text, onReply: onReply, onForward: onForward)
            }
        } else { content }
    }
}

/// 行を左へスワイプして返信（a300）。横が縦の1.5倍超の左ドラッグだけを拾うので、縦スクロール・文字選択・左端の戻るスワイプと競合しない。
/// 受けはセルのUIKitのpan（`LeftSwipe`）。SwiftUIのDragGestureを行に付けると、ログの縦スクロールが始まる角度が縦から約50°へ狭まった（a424）。
/// Macはマウスのドラッグが文字選択なので付けない。
private struct ReplySwipe: ViewModifier {
    let onReply: () -> Void
    private static let commit: CGFloat = 56
    @State private var shift: CGFloat = 0
    @State private var armed = false

    func body(content: Content) -> some View {
        content
            .offset(x: shift)
            .overlay(alignment: .trailing) {
                Image(systemName: "arrowshape.turn.up.left.circle.fill")
                    .font(.title3)
                    .foregroundStyle(BellTheme.muted)
                    .opacity(min(1, -shift / 24))
                    .scaleEffect(armed ? 1.2 : 0.9)
                    .offset(x: 28)
                    .accessibilityHidden(true)
            }
            .background(LeftSwipe(
                onChange: { x in
                    shift = max(x * 0.6, -48)
                    armed = -x >= Self.commit
                },
                onEnd: {
                    if armed { onReply() }
                    armed = false
                    withAnimation(.spring(duration: 0.25)) { shift = 0 }
                }))
            .sensoryFeedback(.impact, trigger: armed) { _, new in new }
    }
}

/// 行のセルへ左ドラッグ専用のpanを付ける。縦に近いドラッグでは始まらないので、ログの縦スクロールを妨げない。
private struct LeftSwipe: UIViewRepresentable {
    let onChange: (CGFloat) -> Void
    let onEnd: () -> Void

    func makeUIView(context: Context) -> LeftSwipeView {
        let view = LeftSwipeView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: LeftSwipeView, context: Context) {
        view.onChange = onChange
        view.onEnd = onEnd
    }
}

private final class LeftSwipeView: UIView {
    var onChange: (CGFloat) -> Void = { _ in }
    var onEnd: () -> Void = {}
    private lazy var pan: UIPanGestureRecognizer = {
        let pan = UIPanGestureRecognizer(target: self, action: #selector(panned(_:)))
        pan.delegate = Self.gate
        return pan
    }()

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        pan.view?.removeGestureRecognizer(pan)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil else { return }
        var ancestor = superview
        while let view = ancestor, !(view is UICollectionViewCell) { ancestor = view.superview }
        ancestor?.addGestureRecognizer(pan)
    }

    private static let gate = LeftSwipeGate()

    private final class LeftSwipeGate: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let move = pan.translation(in: pan.view)
            return move.x < 0 && abs(move.x) > abs(move.y) * 1.5
        }
    }

    @objc private func panned(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .changed: onChange(pan.translation(in: pan.view).x)
        case .ended, .cancelled, .failed: onEnd()
        default: break
        }
    }
}

private extension View {
    @ViewBuilder func replySwipe(_ onReply: (() -> Void)?) -> some View {
        #if targetEnvironment(macCatalyst)
        self
        #else
        if let onReply { modifier(ReplySwipe(onReply: onReply)) } else { self }
        #endif
    }
}

/// ルームのメンバー発言を、アバター横に置く1行目と、カード全幅で出す残りへ分ける。
/// 1行目が箇条書き・コード・見出し・引用・表などのブロックなら横には置かない（first は空）。
struct RoomLead: Equatable {
    let first: String
    let rest: String

    init(first: String, rest: String) { self.first = first; self.rest = rest }

    init(_ text: String) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let line = body.prefix { !$0.isNewline }
        if line.range(of: #"^(\s{4,}|\s*([-*+>#|]|```|~~~|\d+[.)]\s))"#, options: .regularExpression) != nil {
            first = ""; rest = body
        } else {
            first = String(line)
            rest = String(body.dropFirst(line.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
}

extension TimelineMessage {
    /// The row's split of a room member's body into the line beside the avatar and the rest; nil when the row shows it whole.
    func roomLead(isRoom: Bool, thinking: Bool = false) -> RoomLead? {
        guard isRoom, !isOutgoing, !isPeer, !thinking, displayedImageURLs.isEmpty,
              replyTo == nil, (files ?? []).isEmpty, image != true,
              origin.map({ !($0.isForward || $0.isShare) }) ?? true,
              let text = message else { return nil }
        return RoomLead(text)
    }

    /// The strings the row hands to `MessageText`; the list prewarms exactly these (conversation.md「本文と一覧への反映」).
    func bodySources(isRoom: Bool) -> [String] {
        var row = self
        if let event = machineEvent {
            guard event.isBubble else { return [] }
            row = replacingText(event.text)
        }
        guard !row.isPeer, let text = row.message, !text.isEmpty else { return [] }
        if let origin = row.origin, origin.isForward || origin.isShare {
            let parts = origin.split(text)
            return [parts.comment, parts.content].filter { !$0.isEmpty }
        }
        guard let lead = row.roomLead(isRoom: isRoom) else { return [text] }
        return [lead.first, lead.rest].filter { !$0.isEmpty }
    }
}

private struct MessageRow: View, Equatable {
    let message: TimelineMessage
    let isRoom: Bool
    let bot: Bot?
    let senderBot: Bot?
    /// A 1:1 log: main's header is the Bot's name alone.
    let directLog: Bool
    let api: BellAPI
    /// 思考の吹き出し。本文は薄い斜体で、操作はコピーだけ。
    let thinking: Bool
    let onOpenSender: (String) -> Void
    let onReply: (() -> Void)?
    let onForward: (() -> Void)?
    let onQuote: ((String) -> Void)?
    let highlight: MarkdownHighlight?
    let onJump: (ReplyReference) -> Void
    let onOpenPeer: () -> Void
    let onOpenImages: ([String]) -> Void
    @Environment(\.horizontalSizeClass) private var sizeClass

    /// 反対側の余白は左右の向きが分かる分だけ。
    private var oppositeGap: CGFloat { sizeClass == .compact ? 14 : 22 }

    private var isRoomMemberCard: Bool { isRoom && !message.isOutgoing && !message.isPeer }

    /// ルームのメンバー発言: 左上に44ptのアバター、横に名前（上）と本文の1行目（下端そろえ）。
    /// 1行目を横に置けるのは、引用・画像・ファイル・転送・思考が無い通常の本文だけ（置けなければ名前だけ）。
    private var roomLead: RoomLead? {
        message.roomLead(isRoom: isRoom, thinking: thinking)
    }

    @ViewBuilder private func senderHeader(_ name: String, color: Color, lead: RoomLead? = nil) -> some View {
        if isRoomMemberCard {
            HStack(alignment: .top, spacing: 8) {
                let avatar = AvatarView(name: name, avatar: senderBot?.avatar ?? "",
                                        color: AvatarTone.accent(for: senderBot), size: 44)
                if let senderBot {
                    Button { onOpenSender(senderBot.id) } label: { avatar }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(verbatim: name))
                        .accessibilityIdentifier("room-message-avatar-\(message.id)")
                } else {
                    avatar
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.system(size: 16.5, weight: .bold)).foregroundStyle(senderNameColor(color))
                        .lineLimit(1).truncationMode(.tail)
                    if let lead, !lead.first.isEmpty {
                        Spacer(minLength: 0)
                        MessageText(source: lead.first, accessibilityIdentifier: "message-text-\(message.id)",
                                    onReply: onReply, onForward: onForward, onQuote: onQuote, highlight: highlight)
                            .equatable()
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
        } else {
            // A folded room send names every recipient, so its line wraps.
            Text(name).font(.system(size: BellTheme.conversationLabelFontSize, weight: .bold)).foregroundStyle(senderNameColor(color))
                .lineLimit(message.roomSend == nil ? 1 : nil).truncationMode(.tail)
        }
    }

    static func == (lhs: MessageRow, rhs: MessageRow) -> Bool {
        lhs.message == rhs.message && lhs.isRoom == rhs.isRoom && lhs.directLog == rhs.directLog
            && lhs.bot?.id == rhs.bot?.id && lhs.bot?.color == rhs.bot?.color
            && lhs.bot?.avatar == rhs.bot?.avatar
            && lhs.senderBot?.id == rhs.senderBot?.id && lhs.senderBot?.color == rhs.senderBot?.color
            && lhs.senderBot?.avatar == rhs.senderBot?.avatar
            && lhs.senderBot?.roomSenderName == rhs.senderBot?.roomSenderName
            && lhs.api === rhs.api && lhs.thinking == rhs.thinking
            && (lhs.onReply == nil) == (rhs.onReply == nil) && (lhs.onForward == nil) == (rhs.onForward == nil)
            && lhs.highlight == rhs.highlight
    }

    private var senderName: String? {
        if message.isPeer { return message.peerName }
        if let send = message.roomSend { return send.recipients }
        if isRoom && !message.isOutgoing {
            // Built by `namingClones`; a member missing from the list keeps the server's name.
            if message.isCloneSpeech, let name = message.sender?.name { return name }
            return (directLog ? senderBot?.name : senderBot?.roomSenderName) ?? message.author?.title
        }
        return nil
    }
    private var bubbleAccent: Color { AvatarTone.accent(for: isRoom ? senderBot : bot) }
    private var hasImageStack: Bool { message.displayedImageURLs.count > 1 }
    private var hasBubbleContent: Bool {
        message.replyTo != nil || !hasImageStack || message.message?.isEmpty == false
    }

    private var showsActions: Bool { BubbleActions.shows(text: message.message, onReply: onReply, onForward: onForward) }

    private func actionsOverlay(_ on: Bool) -> ActionsOverlay {
        ActionsOverlay(enabled: on && showsActions, outgoing: message.isOutgoing, id: message.id, text: message.message,
                       onReply: onReply, onForward: onForward)
    }

    var body: some View {
        if message.isPeer {
            Button(action: onOpenPeer) {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: message.peerLabel(logName: bot?.name))
                        if let summary = message.requestSummary, !summary.isEmpty {
                            Text(verbatim: summary).multilineTextAlignment(.leading)
                        }
                    }
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold))
                }
                .font(.system(size: BellTheme.conversationLabelFontSize))
                .foregroundStyle(BellTheme.muted)
                .padding(.horizontal, 15)
                .padding(.vertical, 9)
                .background(.white.opacity(0.75), in: RoundedRectangle(cornerRadius: 18))
            }
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity)
        } else {
            HStack(alignment: .bottom, spacing: 8) {
                if message.isOutgoing { Spacer(minLength: oppositeGap) }
                VStack(alignment: message.isOutgoing ? .trailing : .leading, spacing: 5) {
                    if hasImageStack {
                        if let senderName, !senderName.isEmpty {
                            senderHeader(senderName, color: bubbleAccent)
                        }
                        MessageImages(paths: message.displayedImageURLs, messageID: message.id,
                                      outgoing: message.isOutgoing, api: api, onOpen: onOpenImages)
                            .padding(.bottom, hasBubbleContent ? 8 : 0)
                            .modifier(actionsOverlay(!hasBubbleContent))
                    }
                    if hasBubbleContent {
                        VStack(alignment: .leading, spacing: 8) {
                            if !hasImageStack, let senderName, !senderName.isEmpty {
                                senderHeader(senderName, color: message.isOutgoing ? BellTheme.muted : bubbleAccent, lead: roomLead)
                            }
                            if let reply = message.replyTo { ReplyQuote(reply: reply, accent: bubbleAccent, onJump: onJump) }
                            if !hasImageStack && !message.displayedImageURLs.isEmpty {
                                MessageImages(paths: message.displayedImageURLs, messageID: message.id,
                                              outgoing: message.isOutgoing, api: api, onOpen: onOpenImages)
                            } else if message.displayedImageURLs.isEmpty && message.image == true {
                                Label((message.imageCount ?? 1) > 1 ? "画像\(message.imageCount!)枚" : "画像", systemImage: "photo")
                                    .font(.subheadline)
                            }
                            ForEach(message.files ?? [], id: \.name) { file in
                                Label(file.name, systemImage: "doc").font(.subheadline)
                            }
                            if let text = message.message, !text.isEmpty, roomLead.map({ $0.rest.isEmpty }) != true {
                                if let origin = message.origin, origin.isForward || origin.isShare {
                                    originBody(origin, text: text)
                                } else if thinking {
                                    SelectableText(text, font: UIFont.italicSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .body).pointSize),
                                                   color: BellTheme.ink.opacity(0.55))
                                        .accessibilityIdentifier("message-text-\(message.id)")
                                } else {
                                    MessageText(source: roomLead?.rest ?? text,
                                                accessibilityIdentifier: roomLead == nil ? "message-text-\(message.id)" : "message-rest-\(message.id)",
                                                onReply: onReply, onForward: onForward, onQuote: onQuote, highlight: highlight)
                                        .equatable()
                                }
                            }
                        }
                        .foregroundStyle(BellTheme.ink)
                        .padding(.horizontal, sizeClass == .compact ? 13 : 16)
                        .padding(.vertical, 12)
                        .background(message.isOutgoing ? .white : bubbleAccent.opacity(0.18),
                                    in: RoundedRectangle(cornerRadius: 21, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 21).strokeBorder(
                            message.isOutgoing ? BellTheme.line : bubbleAccent.opacity(0.35)))
                        // 本文のある吹き出しは長押しで文字を選ぶ。返信は選択メニュー（MessageText）にある。
                        .contextMenu {
                            if message.message?.isEmpty != false {
                                if let onReply { Button("返信", systemImage: "arrowshape.turn.up.left", action: onReply) }
                                if let onForward { Button("転送", systemImage: "arrowshape.turn.up.right", action: onForward) }
                            }
                        }
                        .modifier(actionsOverlay(true))
                    }
                    ForEach(message.roomSend?.lines ?? [], id: \.text) { line in
                        Text(verbatim: line.text)
                            .font(.system(size: BellTheme.listDetailFontSize))
                            .foregroundStyle(line.danger ? BellTheme.danger : BellTheme.muted)
                            .multilineTextAlignment(.trailing)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 5)
                    }
                    HStack(spacing: 6) {
                        if message.isFork { ForkSeatBadge() }
                        if let clone = message.cloneRecipient {
                            Text(verbatim: "→ \(clone)")
                                .font(.system(size: BellTheme.listDetailFontSize, weight: .semibold))
                                .foregroundStyle(BellTheme.violetText)
                        }
                        Text([BellDate.short(message.at), statusLabel].filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.system(size: BellTheme.listDetailFontSize))
                            .foregroundStyle(message.status == "failed" && !message.completionUnknown && !namesUnreached ? BellTheme.danger : BellTheme.muted)
                    }
                    .padding(.horizontal, 5)
                }
                if !message.isOutgoing { Spacer(minLength: oppositeGap) }
            }
            .replySwipe(onReply)
        }
    }

    /// 転送・共有の行：小さな印、オーナー自身のコメント、内容は引用ブロック（conversation forward.md）。
    private func originBody(_ origin: MessageOrigin, text: String) -> some View {
        let parts = origin.split(text)
        return VStack(alignment: .leading, spacing: 6) {
            Label(origin.isForward ? String(localized: "転送") : (origin.app.map { String(localized: "共有（\($0)）") } ?? String(localized: "message.sharedFrom")),
                  systemImage: origin.isForward ? "arrowshape.turn.up.right" : "square.and.arrow.down")
                .font(.system(size: BellTheme.conversationLabelFontSize, weight: .bold))
                .foregroundStyle(BellTheme.muted)
                .accessibilityIdentifier("origin-mark-\(message.id)")
            if origin.isForward, let name = origin.fromName {
                Text(origin.at.map { String(localized: "\(name)・\(BellDate.short($0))") } ?? name)
                    .font(.system(size: 12)).foregroundStyle(BellTheme.muted)
            }
            if !parts.comment.isEmpty {
                MessageText(source: parts.comment, accessibilityIdentifier: "message-comment-\(message.id)",
                            onReply: onReply, onForward: onForward, highlight: nil)
                    .equatable()
            }
            if !parts.content.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    ReplyQuoteBar(accent: bubbleAccent)
                    MessageText(source: parts.content, accessibilityIdentifier: "message-text-\(message.id)",
                                onReply: onReply, onForward: onForward, onQuote: onQuote, highlight: highlight)
                        .equatable()
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// The lines under a folded room send replace the overall status: one missed member is not everyone's failure.
    private var namesUnreached: Bool { message.roomSend?.lines.isEmpty == false }

    private var statusLabel: String {
        guard message.isOutgoing, !namesUnreached else { return "" }
        return switch message.status {
        case "submitting": String(localized: "受付確認中")
        case "accepted": String(localized: "受付済み・反映待ち")
        case "queued": String(localized: "送信待ち")
        case "running": String(localized: "処理中")
        case "stopped": String(localized: "中断")
        case "delivered": String(localized: "配達済み")
        case "failed": message.completionUnknown ? (isRoom ? String(localized: "完了未確認の宛先あり") : String(localized: "受付済み・完了未確認")) : String(localized: "配達失敗")
        default: ""
        }
    }
}

/// 吹き出しの中の引用。元が読めない時は固定の一行で、押せない。
/// Accent-coloured names stay 4.5:1 on the 18% accent bubble; violetLight is the darkest paper behind it.
private func senderNameColor(_ color: Color) -> Color {
    color == BellTheme.muted ? color : LatticePalette.readable(color, over: BellTheme.violetLight, fill: 0.18)
}

private struct ReplyQuote: View {
    let reply: ReplyReference
    let accent: Color
    let onJump: (ReplyReference) -> Void

    var body: some View {
        if reply.available {
            Button { onJump(reply) } label: {
                HStack(spacing: 8) {
                    ReplyQuoteBar(accent: accent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(reply.senderID == "user" ? String(localized: "あなた") : (reply.senderName ?? String(localized: "メンバー")))
                            .font(.system(size: BellTheme.conversationLabelFontSize, weight: .bold))
                            .foregroundStyle(senderNameColor(accent))
                        Text(reply.quotedText)
                            .font(BellTheme.messageHelperFont)
                            .foregroundStyle(BellTheme.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("返信元: \(reply.quotedText)")
            .accessibilityHint("元のメッセージへ移動")
            .accessibilityIdentifier("reply-quote-\(reply.id)")
        } else if reply.part {
            // 元が無くても、選んだ文章は残っている。
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    ReplyQuoteBar(accent: accent)
                    Text(reply.quotedText)
                        .font(BellTheme.messageHelperFont)
                        .foregroundStyle(BellTheme.ink)
                        .lineLimit(2)
                }
                .fixedSize(horizontal: false, vertical: true)
                Text("元のメッセージを表示できません")
                    .font(.system(size: 12))
                    .foregroundStyle(BellTheme.ink)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("reply-quote-unavailable-part")
        } else {
            Text("元のメッセージを表示できません")
                .font(BellTheme.messageHelperFont)
                .foregroundStyle(BellTheme.ink)
                .accessibilityIdentifier("reply-quote-unavailable")
        }
    }
}

private struct ReplyQuoteBar: View {
    let accent: Color
    var body: some View {
        RoundedRectangle(cornerRadius: 1.5).fill(accent.opacity(0.7)).frame(width: 3)
    }
}

/// 「分身」: a row of the read-only fork inquiry (conversation fork-inquiry.md "Records and display").
/// The server's working word with only its trailing dots changing (no spinner, no pill, no bot name).
private struct WorkingWordLine: View {
    let word: String
    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { context in
            let dots = Int(context.date.timeIntervalSinceReferenceDate / 0.5) % 4
            // The invisible full-width dots keep the word from shifting as the dots change.
            (Text(word) + Text(String(repeating: ".", count: dots)) + Text(String(repeating: ".", count: 3 - dots)).foregroundStyle(.clear))
        }
    }
}

private struct ForkSeatBadge: View {
    var body: some View {
        Label("分身", systemImage: "arrow.triangle.branch")
            .font(.system(size: BellTheme.listDetailFontSize, weight: .semibold))
            .foregroundStyle(BellTheme.violet)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(BellTheme.violetLight.opacity(0.75), in: Capsule())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("分身")
    }
}

/// メンバー間の連絡の全文。会話の根のシートとして開く。
private struct PeerMessageSheet: View {
    let message: TimelineMessage
    let api: BellAPI
    @State private var gallery: ConversationGallery?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 15) {
                    Text(message.peerName ?? String(localized: "メンバー"))
                        .font(.title2.bold())
                    Text(BellDate.long(message.at)).font(BellTheme.messageHelperFont).foregroundStyle(BellTheme.muted)
                    if let text = message.message {
                        MessageText(source: text, fontSize: BellTheme.peerMessageFontSize, lineSpacing: 0,
                                    accessibilityIdentifier: "message-text-\(message.id)")
                            .equatable()
                    }
                    if !message.displayedImageURLs.isEmpty {
                        MessageImages(paths: message.displayedImageURLs, messageID: message.id,
                                      outgoing: message.isOutgoing, api: api) { gallery = ConversationGallery(paths: $0) }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(22)
            }
            .background(BellBackground())
            .navigationTitle("メンバー間の連絡")
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .fullScreenCover(item: $gallery) { MessageImageGallery(paths: $0.paths, api: api) }
    }
}
