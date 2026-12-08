import SwiftUI

/// What the first screen says while this device is not yet approved or paid (Owner 2026-11-24, row first-screen-parent-approval; 決裁箱 is the model). Same entry and layout on every client.
enum FirstScreenWords {
    static let purpose = String(localized: "AIのチームに、スマホやPCから指示できます。")
    static let requirement = String(localized: "BellTeamは、ご自身のサーバー（Docker）で動かし、ご自身のAI（Claude CodeやCodexなど）のアカウントをつないで使うアプリです。購読料はこのアプリの利用料で、サーバーとAIの費用は別にかかります。")
    static let waitingTitle = String(localized: "使っている端末の承認を待っています")
}

/// The app, or the first approval screen when this device's own store check found nothing paid (a540). It stands before every other screen, the server setup included: the local form needs no server.
struct ReadyGate<Content: View>: View {
    @ObservedObject var billing: BillingStore
    @ViewBuilder let content: Content

    var body: some View {
        if billing.requiresPurchase { FirstApprovalView() } else { content }
    }
}

struct FirstApprovalView: View {
    @EnvironmentObject private var store: AppStore

    var body: some View { Content(account: store.localAccount) }

    private struct Content: View {
        @ObservedObject var account: LocalAccount
        @EnvironmentObject private var store: AppStore
        @State private var joining = false
        /// Layer 2: the new phone takes the parent role from a working old parent (makeRequest handOver; contract 1.69 11.13 rule 2).
        @State private var handOver = false

        var body: some View {
            ZStack {
                BellBackground()
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        if let request = account.request { waiting(request) } else { start }
                    }
                    .padding(.horizontal, 24)
                    .frame(maxWidth: 620)
                    .padding(.vertical, 40)
                    .frame(maxWidth: .infinity)
                }
            }
            .sheet(isPresented: $account.confirmingStart) { PurchaseConfirmation(account: account) }
        }

        /// Layer 1 and 2 (contract 1.73 11.12): a pure two-choice screen. No Apple or Google sign-in stands before the start button, and no device or subscription management lives here (Settings).
        @ViewBuilder private var start: some View {
            VStack(spacing: 8) {
                Image("BellAppIcon").resizable().scaledToFit().frame(width: 88, height: 88)
                    .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous)).accessibilityHidden(true)
                Text("BellTeam").font(.system(size: 34, weight: .bold, design: .rounded)).foregroundStyle(BellTheme.ink)
                    .accessibilityIdentifier("first-screen-title")
                Text(FirstScreenWords.purpose).font(.subheadline).foregroundStyle(BellTheme.muted)
                Text(FirstScreenWords.requirement).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.ink)
                    .multilineTextAlignment(.center).accessibilityIdentifier("first-screen-requirement")
            }
            .frame(maxWidth: .infinity)
            if joining { joinChoice } else {
                VStack(alignment: .leading, spacing: 14) {
                    Button { Task { await account.startHere { try await account.openEntry(for: store) } } } label: { Text("この端末で始める・再開").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                        .disabled(account.busy).accessibilityIdentifier("first-screen-start")
                    Text(LocalAccount.freePeriodNotice).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                        .accessibilityIdentifier("first-screen-free-period")
                    Button { joining = true } label: { Text("他の端末から参加する").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered).controlSize(.large)
                        .disabled(account.busy).accessibilityIdentifier("first-screen-join")
                    status
                    legalLinks
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(20).bellCard()
            }
        }

        private var status: some View { AccountStatusLines(account: account, prefix: "first-screen") }
        private var legalLinks: some View { LegalLinks() }

        /// Layer 2: the child picks Apple or Google; one tap makes the single request (it signs in once itself) and shows the QR.
        @ViewBuilder private var joinChoice: some View {
            VStack(alignment: .leading, spacing: 14) {
                Text(LocalAccount.signInGuidance).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                    .accessibilityIdentifier("first-screen-join-guidance")
                Toggle("機種変更で親を引き継ぐ", isOn: $handOver).disabled(account.busy).accessibilityIdentifier("first-screen-handover")
                Button { Task { await account.showRequest("apple", handOver: handOver) } } label: { Text("Appleでサインイン").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).tint(.black).controlSize(.large)
                    .disabled(account.busy).accessibilityIdentifier("first-screen-join-apple")
                if account.offersGoogle {
                    Button { Task { await account.showRequest("google", handOver: handOver) } } label: { Text("Googleでサインイン").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered).controlSize(.large)
                        .disabled(account.busy).accessibilityIdentifier("first-screen-join-google")
                }
                Button("戻る") { joining = false }.buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("first-screen-join-back")
                status
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(20).bellCard()
        }

        /// After sign-in on a device that is not approved: title, QR, how long it holds, the Owner's QR text, the way out.
        @ViewBuilder private func waiting(_ request: LocalAccount.Request) -> some View {
            VStack(spacing: 14) {
                Text(FirstScreenWords.waitingTitle)
                    .font(.system(size: 26, weight: .bold, design: .rounded)).foregroundStyle(BellTheme.ink)
                    .multilineTextAlignment(.center).accessibilityIdentifier("first-screen-waiting")
                if let image = ServerLoginView.qrImage(request.qr) {
                    Image(uiImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 240, height: 240)
                        .padding(10).background(.white, in: RoundedRectangle(cornerRadius: 8))
                        .accessibilityLabel("確認用のQRコード")
                }
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("\(request.expiresAt.formatted(Date.FormatStyle(locale: Locale(identifier: "ja_JP")).hour(.defaultDigits(amPM: .omitted)).minute(.twoDigits))) まで有効")
                        .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
                Text(LocalAccount.qrGuidance).font(.subheadline.weight(.semibold)).accessibilityIdentifier("first-screen-qr-guidance")
                if let code = request.code { JoinCodeBlock(code: code, hint: JoinCodeWords.ownHint) }
                ReturnLinkPasteBox(account: account, statusPrefix: "first-screen")
                Button("やめる") { account.cancelRequest() }.buttonStyle(.bordered).accessibilityIdentifier("first-screen-cancel")
            }
            .frame(maxWidth: .infinity)
        }
    }
}

/// The spinner, the result and the error of a press, right under the pressed buttons inside the visible card (Owner 2026-12-08; contract 1.73).
struct AccountStatusLines: View {
    @ObservedObject var account: LocalAccount
    let prefix: String

    var body: some View {
        if account.busy { ProgressView().frame(maxWidth: .infinity).accessibilityIdentifier("\(prefix)-busy") }
        if let message = account.message { Text(message).font(BellTheme.secondaryFont).accessibilityIdentifier("\(prefix)-message") }
        if let error = account.errorText { Text(error).font(BellTheme.secondaryFont).foregroundStyle(.red).accessibilityIdentifier("\(prefix)-error") }
    }
}

struct LegalLinks: View {
    var body: some View {
        HStack(spacing: 16) {
            Link("利用規約", destination: BillingStore.configuration.termsUrl)
            Link("プライバシー方針", destination: BillingStore.configuration.privacyPolicyUrl)
            Link("サポート", destination: BillingStore.configuration.supportUrl)
        }.font(.footnote)
    }
}

extension LocalAccount {
    /// The entry the product starts once this device is paid: with a server it asks the server, with none it stops at the key.
    func openEntry(for store: AppStore) async throws {
        guard let body = store.serverURL else { return }
        try await makeRegisteredDeviceRecovery(for: body, cookieStorage: store.api.cookieStorage).openEntry()
    }
}

/// Contract 1.73 11.13 rule 1: the warning, the privacy reason and the child advice are in this compact confirmation, opened only when the store has no active subscription (first screen and Settings). Never inline.
struct PurchaseConfirmation: View {
    @ObservedObject var account: LocalAccount
    @EnvironmentObject private var store: AppStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                PurchaseWarningView()
                Button { Task { await account.subscribeAndStart { try await account.openEntry(for: store) } } } label: { Text("購読する（月980円・最初の1か月無料）").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).controlSize(.large).disabled(account.busy)
                    .accessibilityIdentifier("first-screen-purchase")
                Button("購入を復元") { Task { await account.restoreAndStart { try await account.openEntry(for: store) } } }
                    .buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("first-screen-restore")
                Button("やめる", role: .cancel) { account.confirmingStart = false }
                    .buttonStyle(.bordered).disabled(account.busy).accessibilityIdentifier("first-screen-purchase-cancel")
                AccountStatusLines(account: account, prefix: "first-screen")
                LegalLinks()
            }
            .padding(24)
        }
        .presentationDetents([.large])
    }
}
