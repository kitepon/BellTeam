import LoginBilling
import SwiftUI

/// 利用と課金の「BellTeamの購読」カード（a540、契約1.36 10章）: この端末のStoreで購読を確かめる、QRで別の端末の確認を受ける、QRを読んで別の端末を承認する。
/// 「アカウントを削除」はこのカードの最後に置く（App Reviewの要件。ほかのOSもこの置き場と文を写す）。
enum AccountDeletionWords {
    static let signOut = String(localized: "サインアウト")
    static let button = String(localized: "アカウントを削除")
    static let title = String(localized: "アカウントを削除しますか？")
    static let confirm = String(localized: "削除する")
    static let signOutTitle = String(localized: "サインアウトしますか？")
    static let signOutConfirm = String(localized: "サインアウト")
    static let signOutMessage = String(localized: "この端末のサインインを終えます。Appleの購読と、サーバーの会話・設定は消えません。もう一度サインインすると、続きから使えます。")
    static let cancel = String(localized: "やめる")
    static let message = String(localized: "この端末のBellTeamのサインインと、受け取った購読の確認を消します。決裁箱のサインインと鍵、サーバーのトークン、保存した会話の写しも消して、最初の画面に戻ります。BellTeamは、名前・メールアドレス・購入の記録を、サーバーにも運営にも持っていません。決裁箱は、サインインを終えるだけです。決裁箱のアカウントと申請は消えません。消すには、決裁箱のアプリでアカウントを削除してください。決裁箱の運営には、止めたサインインのランダムな番号も最長14日残ります。ほかの端末のサインインは、その端末で終えてください。購読はAppleのものなので、この操作では解約されません。解約は「設定」のApple Accountの購読から行ってください。サーバーの会話や設定は消えません。")
    static let doneTitle = String(localized: "アカウントを削除しました")
    static let done = String(localized: "この端末のサインインとデータを消しました。BellTeamの運営は、あなたに関する情報を持っていません。あなたのサーバーの会話と設定は残ります。決裁箱のアカウントは、決裁箱のアプリで削除するまで残ります。購読を止めるには、Apple Accountの購読の管理から解約してください。")
    static let failedTitle = String(localized: "アカウントの削除を終えられませんでした")
    static let partApprovalBox = String(localized: "決裁箱のサインイン")
    static let partBellTeam = String(localized: "BellTeamの購読の確認")
    static let retryNote = String(localized: "つながる場所でもう一度「アカウントを削除」を押すと、続きから終えます。すでに終えた手順はそのままです。")

    /// 終えられなかった部分と理由。通信が無い・運営に届かない・そのほか、の3つだけ。
    static func reason(_ error: Error) -> String {
        if (error as? URLError)?.code == .notConnectedToInternet || (error as? LoginBillingError)?.code == "network" { return String(localized: "ネットワークにつながっていません") }
        if let e = error as? LoginBillingError, e.status >= 500 || e.code == "internal" { return String(localized: "決裁箱の運営に届きません") }
        return String(localized: "処理できませんでした")
    }

    static func failure(parts: [String], reason: String) -> String {
        let joined = parts.joined(separator: String(localized: "と"))
        return String(localized: "\(joined)を消せませんでした（\(reason)）。\(retryNote)")
    }
}

/// 削除の1段目。全部を試し（終えられる手順は終える）、1つでも失敗したら、どの部分がなぜかの本文を返す。全部通ればnil。
enum AccountDeletion {
    struct Step { let part: String; let run: () async throws -> Void }

    static func removePasses(_ steps: [Step]) async -> String? {
        var failed: [(part: String, error: Error)] = []
        for step in steps {
            do { try await step.run() } catch { failed.append((step.part, error)) }
        }
        guard let first = failed.first else { return nil }
        return AccountDeletionWords.failure(parts: failed.map(\.part), reason: AccountDeletionWords.reason(first.error))
    }
}

/// The words around a pasted join code and its return link, the same as Windows, Linux and Android.
enum ApproveCodeWords {
    static let paste = String(localized: "コードを貼り付ける")
    static let use = String(localized: "このコードで承認する")
    static let returnLead = String(localized: "相手の端末には直接届きませんでした。次のリンクで、QRを出している端末に戻ってください。")
    static let returnOpen = String(localized: "リンクを開く")
    static let returnCopy = String(localized: "リンクをコピー")
    static let notACode = String(localized: "QRが正しくありません。相手の画面で新しいQRを出してください。")
}

/// 「サインアウト」と「アカウントを削除」: the way out of the account, on the subscription card and on the first screen, each behind a confirmation.
struct AccountExitButtons: View {
    @ObservedObject var account: LocalAccount
    @EnvironmentObject private var appStore: AppStore
    @State private var signingOut = false
    @State private var deleting = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(AccountDeletionWords.signOut) { signingOut = true }
                .buttonStyle(.bordered).disabled(account.busy)
                .accessibilityIdentifier("store-sign-out")
            Button(AccountDeletionWords.button, role: .destructive) { deleting = true }
                .buttonStyle(.bordered).disabled(account.busy)
                .accessibilityIdentifier("store-delete-account")
        }
        .confirmationDialog(AccountDeletionWords.signOutTitle, isPresented: $signingOut, titleVisibility: .visible) {
            Button(AccountDeletionWords.signOutConfirm) { Task { await account.signOut() } }
            Button(AccountDeletionWords.cancel, role: .cancel) { }
        } message: { Text(AccountDeletionWords.signOutMessage) }
        .confirmationDialog(AccountDeletionWords.title, isPresented: $deleting, titleVisibility: .visible) {
            Button(AccountDeletionWords.confirm, role: .destructive) { Task { await appStore.deleteAccount() } }
            Button(AccountDeletionWords.cancel, role: .cancel) { }
        } message: { Text(AccountDeletionWords.message) }
        .alert(AccountDeletionWords.failedTitle, isPresented: Binding(get: { appStore.accountDeletionFailure != nil }, set: { if !$0 { appStore.accountDeletionFailure = nil } })) {
            Button("閉じる", role: .cancel) { }
        } message: { Text(appStore.accountDeletionFailure ?? "") }
    }
}

/// The parent's return link (lbr1) pasted on the waiting QR screen, for when the answer did not reach this device over the LAN.
/// `statusPrefix`: when given, the spinner and the result stand right under the button (first screen); Settings shows them at the foot of its card.
struct ReturnLinkPasteBox: View {
    @ObservedObject var account: LocalAccount
    var statusPrefix: String?
    @State private var pasted = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField(ChildJoinWords.pasteReturn, text: $pasted)
                .textFieldStyle(.roundedBorder).textInputAutocapitalization(.never).autocorrectionDisabled()
                .focused($focused)
                .accessibilityIdentifier("return-link-field")
            Button(ChildJoinWords.useReturn) {
                let text = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
                focused = false
                // The text stays until the library took it, so a refusal can be corrected and sent again.
                Task { await account.takePasted(text); if account.errorText == nil { pasted = "" } }
            }
            .buttonStyle(.bordered).disabled(account.busy || pasted.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityIdentifier("return-link-use")
            if let statusPrefix { AccountStatusLines(account: account, prefix: statusPrefix) }
        }
    }
}

struct StoreAccountCard: View {
    @EnvironmentObject private var appStore: AppStore
    @State private var recovery: RegisteredDeviceRecovery?
    @State private var recoverySetupError: String?

    var body: some View {
        Group {
            Content(account: appStore.localAccount)
            if let recovery {
                RegisteredDeviceRecoveryCard(recovery: recovery, offersGoogle: appStore.localAccount.offersGoogle)
                    .id(recovery.base)
            }
            if let recoverySetupError {
                Text(recoverySetupError).font(BellTheme.secondaryFont).foregroundStyle(.red)
            }
        }
        .task(id: appStore.serverURL) {
            recovery = nil
            recoverySetupError = nil
            guard let body = appStore.serverURL else { return }
            do {
                recovery = try appStore.localAccount.makeRegisteredDeviceRecovery(for: body, cookieStorage: appStore.api.cookieStorage)
                #if DEBUG
                let arguments = ProcessInfo.processInfo.arguments
                if arguments.contains("-bellbot-preview-handover-qr") {
                    recovery?.setPreviewEnrollment(qr: "lbq4:preview", code: "https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbc1:preview-not-a-real-code", handOver: true)
                }
                #endif
            } catch {
                recoverySetupError = LocalAccount.words(error)
            }
        }
    }

    private struct Content: View {
        @ObservedObject var account: LocalAccount
        @State private var scanning = false
        @State private var pendingPayload: String?
        @State private var pasted = ""
        @EnvironmentObject private var appStore: AppStore

        var body: some View {
            VStack(alignment: .leading, spacing: 14) {
                Text("BellTeamの購読").font(.headline)
                Text(status).font(.subheadline.weight(.semibold)).accessibilityIdentifier("store-contract")
                if !account.hasLiveContract { unpaid } else { approver }
                AccountStatusLines(account: account, prefix: "store")
                Divider()
                AccountExitButtons(account: account)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(20).bellCard()
            .task { await account.start() }
            .sheet(isPresented: $scanning, onDismiss: {
                guard let payload = pendingPayload else { return }
                pendingPayload = nil
                Task { await account.approve(payload) }
            }) {
                #if os(iOS) && !targetEnvironment(macCatalyst)
                NavigationStack {
                    QRScannerView { payload in pendingPayload = payload; scanning = false }
                        .ignoresSafeArea()
                        .navigationTitle("QRを読み取る").navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("閉じる") { scanning = false } } }
                }
                #endif
            }
        }

        private var status: String {
            guard let paid = account.paid else { return String(localized: "購読はまだありません。") }
            guard let until = paid.until else { return String(localized: "購読中です。") }
            return String(localized: "購読中です。（\(until.formatted(date: .abbreviated, time: .shortened))まで）")
        }

        /// 払っていない端末: この端末のStoreで買うか、購読しているスマホにQRを読んでもらう。
        @ViewBuilder private var unpaid: some View {
            Button { Task { await account.startHere { try await account.openEntry(for: appStore) } } } label: { Text("購読する（月980円・最初の1か月無料）").frame(maxWidth: .infinity) }
                .buttonStyle(.bellPrimary).controlSize(.large).disabled(account.busy)
                .accessibilityIdentifier("store-purchase")
            Divider()
            Text("購読しているスマホで確認する").font(.subheadline.weight(.semibold))
            Text(LocalAccount.qrLead)
                .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            if let request = account.request {
                if let image = ServerLoginView.qrImage(request.qr) {
                    Image(uiImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 200, height: 200)
                        .accessibilityLabel("確認用のQRコード")
                }
                Text(LocalAccount.qrGuidance).font(BellTheme.secondaryFont).accessibilityIdentifier("store-qr-guidance")
                if let code = request.code { JoinCodeBlock(code: code, hint: JoinCodeWords.ownHint) }
                ReturnLinkPasteBox(account: account)
                ProgressView("スマホの返事を待っています（\(request.expiresAt.formatted(date: .omitted, time: .shortened))まで）")
                Button("やめる") { account.cancelRequest() }.buttonStyle(.bordered).accessibilityIdentifier("store-request-cancel")
            } else {
                Text(LocalAccount.signInGuidance).font(BellTheme.secondaryFont).accessibilityIdentifier("store-signin-guidance")
                HStack {
                    Button("QRを出す（Apple）") { Task { await account.showRequest("apple") } }
                        .buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("store-request-apple")
                    if account.offersGoogle {
                        Button("QRを出す（Google）") { Task { await account.showRequest("google") } }
                            .buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("store-request-google")
                    }
                }
            }
        }

        /// 払っている端末: 別の端末を承認する。QRはカメラのある端末で読み、参加コードの貼り付けはカメラの無い端末（Macも）でもできる（契約1.70 11.12）。
        @ViewBuilder private var approver: some View {
            Divider()
            Text("別の端末を承認する").font(.subheadline.weight(.semibold))
            Text(canScan
                 ? String(localized: "承認したい端末に出ているQRを読み取ります。自分で始めたものだけ承認してください。2台は同じネットワーク（同じLAN）につないでください。")
                 : String(localized: "承認したい端末に出ている参加コードを貼り付けます。自分で始めたものだけ承認してください。2台は同じネットワーク（同じLAN）につないでください。"))
                .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            if canScan {
                Button("QRを読み取る", systemImage: "qrcode.viewfinder") { scanning = true }
                    .buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("store-scan")
            }
            paste
        }

        private var canScan: Bool {
            #if os(iOS) && !targetEnvironment(macCatalyst)
            QRScannerView.isAvailable
            #else
            false
            #endif
        }

        /// 1.60: the wanting device's code, pasted, goes the way a scanned text goes.
        @ViewBuilder private var paste: some View {
            TextField(ApproveCodeWords.paste, text: $pasted)
                .textFieldStyle(.roundedBorder).textInputAutocapitalization(.never).autocorrectionDisabled()
                .accessibilityIdentifier("store-code-field")
            Button(ApproveCodeWords.use) {
                let text = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
                pasted = ""
                Task { await account.approvePasted(text) }
            }
            .buttonStyle(.bordered).disabled(account.busy || pasted.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityIdentifier("store-code-use")
        }
    }

}

struct RegisteredDeviceRecoveryCard: View {
    @ObservedObject var recovery: RegisteredDeviceRecovery
    let offersGoogle: Bool
    @State private var entry: KeyholeEntry?
    @State private var canEnroll = false
    @State private var enrollmentRole: KeyholeRole?
    @State private var enrollmentLink = ""
    @State private var confirmingRecovery = false
    @State private var code = ""
    @State private var busy = false
    @State private var errorText: String?
    @State private var returnLink: LocalAccount.Return?
    @State private var addition: CheckedContinuation<Bool, Never>?
    @State private var additionRole: KeyholeRole = .child
    /// 1.75: a working parent hands its role to this device; it asks for Apple or Google first, then shows the code.
    @State private var choosingHandOver = false
    @State private var submittedCode: String?
    /// The pasted code that waits for the parent's first Apple or Google sign-in (contract 1.73: it happens here, on demand).
    @State private var signInForCode: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if entry != nil || canEnroll {
                VStack(alignment: .leading, spacing: 12) {
                    Text("この端末の役割").font(.headline)
                    if entry == nil {
                        enrollmentControls
                    } else if entry?.role == .child {
                        if recovery.enrollmentCode != nil || recovery.pendingAdd != nil {
                            enrollmentControls
                        } else {
                            Button("使えない親端末から引き継ぐ") { confirmingRecovery = true }
                                .buttonStyle(.borderedProminent)
                                .disabled(busy)
                            handOverButton
                        }
                    } else {
                        Text("この端末は親端末です。")
                        TextField("別の端末の参加コード", text: $code)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .textFieldStyle(.roundedBorder)
                        Button("別の端末を承認する") {
                            submittedCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(busy || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if busy { ProgressView() }
                }
                .padding(20)
                .bellCard()
            }
            if let errorText {
                Text(errorText).font(BellTheme.secondaryFont).foregroundStyle(.red)
            }
            if let failure = recovery.enrollmentFailure {
                Text(failure).font(BellTheme.secondaryFont).foregroundStyle(.red)
            }
        }
        .task { await readRole() }
        .onChange(of: recovery.enrolled) { _, new in if let new { entry = new } }
        .onChange(of: recovery.roleVersion) { _, _ in Task { await readRole() } }
        .task(id: submittedCode) {
            guard let submittedCode else { return }
            await approve(submittedCode)
            self.submittedCode = nil
        }
        .confirmationDialog("親端末の役割を引き継ぎますか？", isPresented: $confirmingRecovery, titleVisibility: .visible) {
            Button("Appleで引き継ぐ") { Task { await recover(provider: "apple") } }
            if offersGoogle {
                Button("Googleで引き継ぐ") { Task { await recover(provider: "google") } }
            }
            Button("やめる", role: .cancel) {}
        } message: {
            Text("これまでの親端末はサインアウトされます。この端末が親になり、登録済みの子端末は残ります。")
        }
        .confirmationDialog(Self.handOverTitle, isPresented: $choosingHandOver, titleVisibility: .visible) {
            Button("Appleで引き継ぐ") { Task { await handOver(provider: "apple") } }
            if offersGoogle {
                Button("Googleで引き継ぐ") { Task { await handOver(provider: "google") } }
            }
            Button("やめる", role: .cancel) {}
        } message: { Text(Self.handOverMessage) }
        .confirmationDialog("この端末を登録しますか？",
                            isPresented: Binding(get: { enrollmentRole != nil }, set: { if !$0 { enrollmentRole = nil } }),
                            titleVisibility: .visible, presenting: enrollmentRole) { role in
            if role == .parent {
                Button("この端末から親として始める") { Task { await enroll(role, provider: nil) } }
            } else {
                Button("Appleで登録する") { Task { await enroll(role, provider: "apple") } }
                if offersGoogle {
                    Button("Googleで登録する") { Task { await enroll(role, provider: "google") } }
                }
            }
            Button("やめる", role: .cancel) {}
        } message: { role in
            if role == .parent {
                Text("現在の本体に、新しい端末の登録を開始します。")
            } else {
                Text("既存の親端末と同じアカウントでサインインします。")
            }
        }
        .confirmationDialog("別の端末を承認する", isPresented: Binding(get: { signInForCode != nil }, set: { if !$0 { signInForCode = nil } }), titleVisibility: .visible) {
            Button("Appleでサインイン") { Task { await signInThenApprove("apple") } }
            if offersGoogle {
                Button("Googleでサインイン") { Task { await signInThenApprove("google") } }
            }
            Button("やめる", role: .cancel) {}
        }
        .sheet(isPresented: Binding(get: { addition != nil }, set: { if !$0 { answer(false) } })) {
            VStack(alignment: .leading, spacing: 16) {
                Text("別の端末を承認しますか").font(.title2.bold())
                Text(Self.additionWords(additionRole))
                HStack {
                    Button("承認") { answer(true) }.buttonStyle(.bellPrimary)
                    Button("やめる", role: .cancel) { answer(false) }.buttonStyle(.bordered)
                }
            }
            .padding(24)
            .presentationDetents([.medium])
        }
        .sheet(item: $returnLink) { back in LocalReturnSheet(back: back) { returnLink = nil } }
        .onDisappear {
            submittedCode = nil
            answer(false)
        }
    }

    @ViewBuilder private var enrollmentControls: some View {
        if recovery.pendingAdd != nil {
            Button(recovery.enrollmentHandOver ? Self.handOverRetry : String(localized: "子端末の登録を再試行する")) {
                Task { await perform { entry = try await recovery.finishEnrollment() } }
            }
            .buttonStyle(.borderedProminent)
            .disabled(busy)
            Button("参加コードを出し直す") {
                Task {
                    await perform {
                        entry = try await recovery.discardPendingAdd()
                        enrollmentLink = ""
                        if entry == nil { enrollmentRole = .child }
                    }
                }
            }
            .disabled(busy)
        } else if let enrollmentCode = recovery.enrollmentCode {
            if let qr = recovery.enrollmentQR, let image = ServerLoginView.qrImage(qr) {
                Image(uiImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 200, height: 200)
                    .accessibilityLabel("確認用のQRコード").accessibilityIdentifier("settings-enrollment-qr")
                Text(LocalAccount.qrGuidance).font(BellTheme.secondaryFont)
            }
            JoinCodeBlock(code: enrollmentCode, hint: String(localized: "親端末の「別の端末を承認する」に参加コードを貼り付けてください。"))
            if let expiresAt = recovery.enrollmentExpiresAt {
                Text(ChildJoinWords.until(expiresAt))
            }
            TextField("親端末が返したリンク", text: $enrollmentLink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textFieldStyle(.roundedBorder)
            Button(recovery.enrollmentHandOver ? Self.handOverFinish : String(localized: "子端末の登録を完了する")) {
                let text = enrollmentLink.trimmingCharacters(in: .whitespacesAndNewlines)
                Task { await perform { entry = try await recovery.takeEnrollment(text); enrollmentLink = "" } }
            }
            .buttonStyle(.borderedProminent)
            .disabled(busy || enrollmentLink.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("やめる") {
                recovery.cancelEnrollment()
                enrollmentLink = ""
            }
            .disabled(busy)
        } else {
            Button("この端末から親として始める") { enrollmentRole = .parent }
                .buttonStyle(.bordered)
                .disabled(busy)
            Button("子端末として登録する") { enrollmentRole = .child }
                .buttonStyle(.borderedProminent)
                .disabled(busy)
            handOverButton
        }
    }

    static let handOverFinish = String(localized: "親の引き継ぎを完了する")
    static let handOverRetry = String(localized: "親の引き継ぎを再試行する")
    static let handOverTitle = String(localized: "機種変更で親を引き継ぎますか？")
    static let handOverMessage = String(localized: "今も使えている古い親端末が手元にある時の引き継ぎです。この端末に出る参加コードを、古い親端末の「別の端末を承認する」に貼り付けます。古い親端末が使えない時は「使えない親端末から引き継ぐ」を使ってください。")

    /// 1.75: the working-parent hand-over, a quiet link in Settings (Layer 2 no longer has it).
    private var handOverButton: some View {
        Button("機種変更で親を引き継ぐ（古い親端末が使える時）") { choosingHandOver = true }
            .buttonStyle(.plain).font(.footnote).foregroundStyle(BellTheme.muted)
            .disabled(busy)
            .accessibilityIdentifier("settings-handover")
    }

    /// What the approving parent confirms: the code's role is child (add a device) or parent (hand the parent role over; the old parent steps down).
    static func additionWords(_ role: KeyholeRole) -> String {
        role == .parent
            ? String(localized: "参加コードを出した端末を新しい親にします。この端末は親ではなくなります。")
            : String(localized: "参加コードを出した端末を子として登録します。")
    }

    private func handOver(provider: String) async {
        await perform { try await recovery.requestCode(provider: provider, handOver: true) }
    }

    private func enroll(_ role: KeyholeRole, provider: String?) async {
        await perform {
            if role == .parent {
                entry = try await recovery.startParent()
            } else if let provider {
                try await recovery.requestCode(provider: provider, handOver: false)
            }
        }
    }

    private func readRole() async {
        do {
            (entry, canEnroll) = try await Self.readRole(using: recovery.client)
        } catch {
            errorText = LocalAccount.words(error)
        }
    }

    static func readRole(using client: KeyholeClient) async throws -> (entry: KeyholeEntry?, canEnroll: Bool) {
        do {
            return (try await client.me(), false)
        } catch let error as LoginBillingError where error.code == "key_missing" || error.code == "no_key" || error.code == "not_signed_in" {
            return (nil, true)
        }
    }

    static func recoverRegisteredChild(_ recovery: RegisteredDeviceRecovery, provider: String) async throws -> KeyholeEntry {
        try await recovery.form.recoverParent(provider, using: recovery.client)
    }

    private func recover(provider: String) async {
        await perform {
            entry = try await Self.recoverRegisteredChild(recovery, provider: provider)
        }
    }

    /// Contract 1.73 (11.2): a parent that started with no sign-in signs in here, the first time it adds a device; the sign-in binds its key in place (no new key, no leave).
    private func approve(_ text: String) async {
        if await recovery.form.keptSignIn() == nil { signInForCode = text; return }
        await answerCode(text)
    }

    private func signInThenApprove(_ provider: String) async {
        guard let text = signInForCode else { return }
        signInForCode = nil
        await perform { try await recovery.form.signInLocal(provider) }
        guard await recovery.form.keptSignIn() != nil else { return }
        await answerCode(text)
    }

    private func answerCode(_ text: String) async {
        await perform {
            if let link = try await recovery.form.answerReplacementCode(text, confirm: { role in
                await confirmAddition(role)
            }) {
                returnLink = LocalAccount.Return(link: link, words: nil)
                code = ""
            }
        }
        // A handed-away parent role changes this device's role: read it again so no stale "親端末です" stays.
        await readRole()
    }

    @MainActor private func confirmAddition(_ role: KeyholeRole) async -> Bool {
        guard !Task.isCancelled else { return false }
        additionRole = role
        return await withCheckedContinuation { addition = $0 }
    }

    private func answer(_ accepted: Bool) {
        let decision = addition
        addition = nil
        decision?.resume(returning: accepted)
    }

    private func perform(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        errorText = nil
        defer { busy = false }
        do { try await work() }
        catch let error as LoginBillingError where error.code == "signin_cancelled" {}
        catch { errorText = LocalAccount.words(error) }
    }
}

/// 1.60: the LAN did not take this phone's answer: the link goes back to the wanting device, opened (same phone) or copied (another). The camera's link can start an answer on any screen, so the root holds this too.
struct LocalReturnSheet: View {
    let back: LocalAccount.Return
    let onClose: () -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(ApproveCodeWords.returnLead).font(.headline).accessibilityIdentifier("store-return-lead")
            if let words = back.words { Text(words).font(.subheadline).foregroundStyle(BellTheme.muted) }
            HStack {
                if let url = URL(string: back.link) {
                    Button(ApproveCodeWords.returnOpen) { openURL(url) }.buttonStyle(.bellPrimary).fixedSize().accessibilityIdentifier("store-return-open")
                }
                Button(ApproveCodeWords.returnCopy) {
                    UIPasteboard.general.setItems([["public.utf8-plain-text": back.link]], options: [.expirationDate: Date().addingTimeInterval(600)])
                }
                .buttonStyle(.bordered).accessibilityIdentifier("store-return-copy")
            }
            Button("閉じる", role: .cancel) { onClose() }.buttonStyle(.bordered).accessibilityIdentifier("store-return-close")
        }
        .padding(24)
        .presentationDetents([.medium, .large])
    }
}

/// 返事の前の確認。自分で始めたものだけ承認してもらう。QRの読み取りでもカメラからのリンクでも出るので、画面でなく根（RootView）が持つ。
struct LocalApprovalSheet: View {
        var role: KeyholeRole?
        let onAnswer: (Bool) -> Void

        /// 1.75: a hand-over of the parent role says that this device steps down; an ordinary add keeps the old words.
        static func title(_ role: KeyholeRole?) -> String {
            role == .parent ? String(localized: "親の引き継ぎを承認しますか") : String(localized: "別の端末を承認しますか")
        }
        static func message(_ role: KeyholeRole?) -> String {
            role == .parent
                ? String(localized: "読み取ったQRの端末を新しい親にします。承認すると、この端末は親ではなくなります。その端末が目の前にあり、自分で始めたものだけ承認してください。")
                : String(localized: "この端末の購読の証明を、読み取ったQRの端末へ送ります。その端末が目の前にあり、自分で始めたものだけ承認してください。")
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                Text(Self.title(role)).font(.title2.bold())
                Text(Self.message(role))
                    .font(.subheadline).foregroundStyle(BellTheme.muted)
                HStack {
                    Button("承認") { onAnswer(true) }.buttonStyle(.bellPrimary).accessibilityIdentifier("store-allow")
                    Button("やめる", role: .cancel) { onAnswer(false) }.buttonStyle(.bordered).accessibilityIdentifier("store-deny")
                }
            }
            .padding(24)
            .presentationDetents([.medium])
            .interactiveDismissDisabled()
        }
}
