import LoginBilling
import SwiftUI

/// 利用と課金の「BellTeamの購読」カード（a540、契約1.36 10章）: この端末のStoreで購読を確かめる、QRで別の端末の確認を受ける、QRを読んで別の端末を承認する。
/// 「アカウントを削除」はこのカードの最後に置く（App Reviewの要件。ほかのOSもこの置き場と文を写す）。
enum AccountDeletionWords {
    static var signOut: String { String(localized: "サインアウト") }
    static var button: String { String(localized: "アカウントを削除") }
    static var title: String { String(localized: "アカウントを削除しますか？") }
    static var confirm: String { String(localized: "削除する") }
    static var signOutTitle: String { String(localized: "サインアウトしますか？") }
    static var signOutConfirm: String { String(localized: "サインアウト") }
    static var signOutMessage: String { String(localized: "この端末のサインインを終えます。Appleの購読と、サーバーの会話・設定は消えません。もう一度サインインすると、続きから使えます。") }
    static var cancel: String { String(localized: "やめる") }
    static var message: String { String(localized: "この端末のBellTeamのサインインと、受け取った購読の確認を消します。決裁箱のサインインと鍵、サーバーのトークン、保存した会話の写しも消して、最初の画面に戻ります。BellTeamは、名前・メールアドレス・購入の記録を、サーバーにも運営にも持っていません。決裁箱は、サインインを終えるだけです。決裁箱のアカウントと申請は消えません。消すには、決裁箱のアプリでアカウントを削除してください。決裁箱の運営には、止めたサインインのランダムな番号も最長14日残ります。ほかの端末のサインインは、その端末で終えてください。購読はAppleのものなので、この操作では解約されません。解約は「設定」のApple Accountの購読から行ってください。サーバーの会話や設定は消えません。") }
    static var doneTitle: String { String(localized: "アカウントを削除しました") }
    static var done: String { String(localized: "この端末のサインインとデータを消しました。BellTeamの運営は、あなたに関する情報を持っていません。あなたのサーバーの会話と設定は残ります。決裁箱のアカウントは、決裁箱のアプリで削除するまで残ります。購読を止めるには、Apple Accountの購読の管理から解約してください。") }
    static var failedTitle: String { String(localized: "アカウントの削除を終えられませんでした") }
    static var partApprovalBox: String { String(localized: "決裁箱のサインイン") }
    static var partBellTeam: String { String(localized: "BellTeamの購読の確認") }
    static var retryNote: String { String(localized: "つながる場所でもう一度「アカウントを削除」を押すと、続きから終えます。すでに終えた手順はそのままです。") }

    /// 終えられなかった部分と理由。通信が無い・運営に届かない・そのほか、の3つだけ。
    static func reason(_ error: Error) -> String {
        if (error as? URLError)?.code == .notConnectedToInternet || ["network", "request_failed"].contains((error as? LoginBillingError)?.code) { return String(localized: "ネットワークにつながっていません") }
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
    static var paste: String { String(localized: "コードを貼り付ける") }
    static var use: String { String(localized: "このコードで承認する") }
    static var returnLead: String { String(localized: "相手の端末には直接届きませんでした。次のリンクで、QRを出している端末に戻ってください。") }
    static var returnOpen: String { String(localized: "リンクを開く") }
    static var returnCopy: String { String(localized: "リンクをコピー") }
    static var notACode: String { String(localized: "QRが正しくありません。相手の画面で新しいQRを出してください。") }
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
            // A placeholder never wraps, so the sentence stands above the field.
            Text(ChildJoinWords.pasteReturn).font(.footnote).foregroundStyle(BellTheme.muted)
                .fixedSize(horizontal: false, vertical: true).accessibilityHidden(true)
            TextField("", text: $pasted)
                .textFieldStyle(.roundedBorder).textInputAutocapitalization(.never).autocorrectionDisabled()
                .focused($focused)
                .accessibilityLabel(ChildJoinWords.pasteReturn)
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
    /// Contract 11.12: only the parent may approve; anyone else is refused with signer_not_parent.
    static func showsApproval(role: KeyholeRole?) -> Bool { role == .parent }

    @State private var role: KeyholeRole?
    @EnvironmentObject private var appStore: AppStore
    @State private var recovery: RegisteredDeviceRecovery?
    @State private var recoverySetupError: String?

    var body: some View {
        Group {
            Content(account: appStore.localAccount, role: role)
            if let recovery {
                RegisteredDeviceRecoveryCard(recovery: recovery, account: appStore.localAccount, role: $role)
                    .id(recovery.base)
            }
            if let recoverySetupError {
                Text(recoverySetupError).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.danger)
            }
        }
        .task(id: appStore.serverURL) {
            recovery = nil
            role = nil
            recoverySetupError = nil
            guard let body = appStore.serverURL else { return }
            do {
                recovery = try appStore.localAccount.makeRegisteredDeviceRecovery(for: body, cookieStorage: appStore.api.cookieStorage)
                #if DEBUG
                let arguments = ProcessInfo.processInfo.arguments
                if arguments.contains("-bellbot-preview-handover-qr") {
                    recovery?.setPreviewEnrollment(qr: "lbq4:preview", handOver: true)
                }
                #endif
            } catch {
                recoverySetupError = LocalAccount.words(error)
            }
        }
    }

    private struct Content: View {
        @ObservedObject var account: LocalAccount
        let role: KeyholeRole?
        @State private var scanning = false
        @State private var pendingPayload: String?
        @State private var pasted = ""
        @EnvironmentObject private var appStore: AppStore
        @ObservedObject private var offer = MonthlyOffer.shared

        var body: some View {
            VStack(alignment: .leading, spacing: 14) {
                Text("BellTeamの購読").font(.headline)
                Text(status).font(.subheadline.weight(.semibold)).accessibilityIdentifier("store-contract")
                if !account.hasLiveContract { unpaid } else if StoreAccountCard.showsApproval(role: role) { approver }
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
            return String(localized: "購読中です。（\(until.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLanguage.locale)))まで）")
        }

        /// 払っていない端末: この端末のStoreで買うか、購読しているスマホにQRを読んでもらう。
        @ViewBuilder private var unpaid: some View {
            Button { Task { await account.startHere { try await account.openEntry(for: appStore) } } } label: { Text(offer.purchaseTitle).frame(maxWidth: .infinity) }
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
                ChildBoundCodeView(initialCode: request.code, boundCode: account.boundCode, hint: JoinCodeWords.ownHint).id(request.qr)
                ReturnLinkPasteBox(account: account)
                ProgressView("スマホの返事を待っています（\(request.expiresAt.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLanguage.locale)))まで）")
                Button("やめる") { account.cancelRequest() }.buttonStyle(.bordered).accessibilityIdentifier("store-request-cancel")
            } else {
                Text(LocalAccount.signInGuidance).font(BellTheme.secondaryFont).accessibilityIdentifier("store-signin-guidance")
                ViewThatFits(in: .horizontal) {
                    HStack { requestButtons }
                    VStack(alignment: .leading) { requestButtons }
                }
            }
        }

        @ViewBuilder private var requestButtons: some View {
            Button("QRを出す（Apple）") { Task { await account.showRequest("apple") } }
                .buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("store-request-apple")
            if account.offersGoogle {
                Button("QRを出す（Google）") { Task { await account.showRequest("google") } }
                    .buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("store-request-google")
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
            TextField(ApproveCodeWords.paste, text: $pasted, prompt: BellTheme.prompt(verbatim: ApproveCodeWords.paste))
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
    @ObservedObject var account: LocalAccount
    private var offersGoogle: Bool { account.offersGoogle }
    @Binding var role: KeyholeRole?
    @State private var entry: KeyholeEntry?
    @State private var canEnroll = false
    @State private var enrollmentRole: KeyholeRole?
    @State private var enrollmentLink = ""
    @State private var confirmingRecovery = false
    @State private var busy = false
    @State private var errorText: String?
    /// 1.75: a working parent hands its role to this device; it asks for Apple or Google first, then shows the code.
    @State private var choosingHandOver = false
    /// 1.75 §11: a parent removes every other keyhole of its entry; a removed device returns to the first screen.
    @State private var confirmingSignOutOthers = false
    @State private var signOutOthersResult: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if entry != nil || canEnroll {
                VStack(alignment: .leading, spacing: 12) {
                    Text("この端末の役割").font(.headline)
                    if entry == nil {
                        enrollmentControls
                    } else if entry?.role == .child {
                        if recovery.enrollmentQR != nil || recovery.pendingAdd != nil {
                            enrollmentControls
                        } else {
                            Text("この端末は子端末です。")
                            Button("使えない親端末から引き継ぐ") { confirmingRecovery = true }
                                .buttonStyle(.bordered)
                                .disabled(busy)
                            handOverButton
                        }
                    } else {
                        // Approving another device lives in the one card above (scan or paste, Apple or Google).
                        Text("この端末は親端末です。")
                        Button("ほかの端末をサインアウト") { confirmingSignOutOthers = true }
                            .buttonStyle(.bordered).disabled(busy)
                            .accessibilityIdentifier("settings-sign-out-others")
                    }
                    if busy { ProgressView() }
                    if let signOutOthersResult {
                        Text(signOutOthersResult).font(BellTheme.secondaryFont).accessibilityIdentifier("settings-sign-out-others-result")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
                .bellCard()
            }
            if let errorText {
                Text(errorText).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.danger)
            }
            if let failure = recovery.enrollmentFailure {
                Text(failure).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.danger)
            }
        }
        .task { await readRole() }
        .task { await followRole() }
        .onChange(of: entry?.role) { _, new in role = new }
        .onChange(of: recovery.enrolled) { _, new in if let new { entry = new } }
        .onChange(of: account.hasOwnStoreContract) { _, own in if !own, enrollmentRole == .parent { enrollmentRole = nil } }
        .onChange(of: recovery.roleVersion) { _, _ in Task { await readRole() } }
        // 「購読する」 starts the entry through its own recovery object, so read the role again once the account's work ends.
        .onChange(of: account.busy) { _, busy in if !busy { Task { await readRole() } } }
        .confirmationDialog("親端末の役割を引き継ぎますか？", isPresented: $confirmingRecovery, titleVisibility: .visible) {
            Button("Appleで引き継ぐ") { Task { await recover(provider: "apple") } }
            if offersGoogle {
                Button("Googleで引き継ぐ") { Task { await recover(provider: "google") } }
            }
            Button("やめる", role: .cancel) {}
        } message: {
            Text("これまでの親端末はサインアウトされます。この端末が親になり、登録済みの子端末は残ります。")
        }
        .confirmationDialog("ほかの端末をサインアウトしますか？", isPresented: $confirmingSignOutOthers, titleVisibility: .visible) {
            Button("ほかの端末をサインアウト", role: .destructive) { Task { await signOutOthers() } }
            Button("やめる", role: .cancel) {}
        } message: {
            Text("この親端末のほかに登録されている端末をすべて外します。外された端末は最初の画面に戻り、もう一度登録するまでAIを使えません。もう一度登録するには、この親端末でQRコードを読んで承認します。")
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
        } else if let qr = recovery.enrollmentQR {
            if let image = ServerLoginView.qrImage(qr) {
                Image(uiImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 200, height: 200)
                    .padding(10).background(.white, in: RoundedRectangle(cornerRadius: 8))
                    .accessibilityLabel("確認用のQRコード").accessibilityIdentifier("settings-enrollment-qr")
            }
            // The code is made only when asked (one more identity proof), so the QR shows after the single sign-in.
            ChildBoundCodeView(initialCode: recovery.enrollmentCode, boundCode: recovery.boundCode,
                               guidance: recovery.enrollmentHandOver ? LocalAccount.handOverQRGuidance : LocalAccount.qrGuidance,
                               hint: String(localized: "親端末の「別の端末を承認する」に参加コードを貼り付けてください。")).id(qr)
            if let expiresAt = recovery.enrollmentExpiresAt {
                Text(ChildJoinWords.until(expiresAt))
            }
            TextField("親端末が返したリンク", text: $enrollmentLink, prompt: BellTheme.prompt("親端末が返したリンク"))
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
            if account.hasOwnStoreContract {
                Button("この端末から親として始める") { enrollmentRole = .parent }
                    .buttonStyle(.bordered)
                    .disabled(busy)
            }
            Button("子端末として登録する") { enrollmentRole = .child }
                .buttonStyle(.borderedProminent)
                .disabled(busy)
            handOverButton
        }
    }

    static var handOverFinish: String { String(localized: "親の引き継ぎを完了する") }
    static var handOverRetry: String { String(localized: "親の引き継ぎを再試行する") }
    static var handOverTitle: String { String(localized: "機種変更で親を引き継ぎますか？") }
    static var handOverMessage: String { String(localized: "今も使えている古い親端末が手元にある時の引き継ぎです。この端末に出るQRコードを古い親端末のカメラで読みます。読めない時は、参加コードを作り、古い親端末の「別の端末を承認する」に貼り付けてください。古い親端末が使えない時は「使えない親端末から引き継ぐ」を使ってください。") }

    /// 1.75: the working-parent hand-over, a button in Settings (Layer 2 no longer has it).
    private var handOverButton: some View {
        Button("機種変更で親を引き継ぐ（古い親端末が使える時）") { choosingHandOver = true }
            .buttonStyle(.bordered)
            .disabled(busy)
            .accessibilityIdentifier("settings-handover")
    }

    private func handOver(provider: String) async {
        await perform { try await recovery.requestCode(provider: provider, handOver: true) }
    }

    private func enroll(_ role: KeyholeRole, provider: String?) async {
        await perform {
            if role == .parent {
                guard account.hasOwnStoreContract else { return }
                entry = try await recovery.startParent()
            } else if let provider {
                try await recovery.requestCode(provider: provider, handOver: false)
            }
        }
    }

    private func readRole() async {
        do {
            entry = try await account.currentRole(recovery)
            canEnroll = entry == nil
            errorText = nil
        } catch let error as LoginBillingError where error.code == "not_signed_in" && recovery.pendingAdd != nil {
            // Approved but not yet on the ledger: keep the card with its retry and discard controls.
            entry = nil
            canEnroll = true
            errorText = nil
        } catch is CancellationError {
            // A newer read owns the card.
        } catch {
            errorText = LocalAccount.words(error)
        }
    }

    /// A hand-over by return link completes on the other device later, with no signal here. Only a changed answer touches the card.
    private func followRole() async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(5))
            guard entry?.role == .parent, !busy else { continue }
            // nil is an answer (no longer registered); only a failed read leaves the card as it is.
            do {
                let next = try await account.currentRole(recovery)
                guard next?.role != .parent else { continue }
                entry = next
                canEnroll = next == nil
            } catch {}
        }
    }

    static func recoverRegisteredChild(_ recovery: RegisteredDeviceRecovery, provider: String) async throws -> KeyholeEntry {
        try await recovery.form.recoverParent(provider, using: recovery.client)
    }

    private func recover(provider: String) async {
        await perform {
            entry = try await account.currentRole(recovery)
            canEnroll = entry == nil
            guard entry?.role == .child else { return }
            entry = try await Self.recoverRegisteredChild(recovery, provider: provider)
        }
    }

    private func signOutOthers() async {
        await perform {
            let removed = try await recovery.client.signOutOthers()
            signOutOthersResult = removed == 0
                ? String(localized: "サインアウトする端末はありませんでした。")
                : String(localized: "ほかの端末を\(removed)台サインアウトしました。")
        }
    }

    private func perform(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        errorText = nil
        signOutOthersResult = nil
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
