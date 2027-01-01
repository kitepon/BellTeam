import SwiftUI

/// What the first screen says while this device is not yet approved or paid (Owner 2026-11-24, row first-screen-parent-approval; 決裁箱 is the model). Same entry and layout on every client.
enum FirstScreenWords {
    static var purpose: String { String(localized: "AIのチームに、スマホやPCから指示できます。") }
    static var requirement: String { String(localized: "BellTeamは、ご自身のサーバー（Docker）で動かし、ご自身のAI（Claude CodeやCodexなど）のアカウントをつないで使うアプリです。") }
    static var waitingTitle: String { String(localized: "使っている端末の承認を待っています") }
}

/// The app, or the first approval screen when this device's own store check found nothing paid (a540). It stands before every other screen, the server setup included: the local form needs no server.
struct ReadyGate<Content: View>: View {
    @ObservedObject var billing: BillingStore
    @EnvironmentObject private var store: AppStore
    @ViewBuilder let content: Content

    var body: some View {
        // F10: a configured server (expired subscriber: read and export) or the explicit free start passes the gate; AI use stays behind BillingStore.requirePaidAccess.
        if billing.requiresPurchase && (store.localAccount.removedByParent || (store.serverURL == nil && !store.continuesWithoutSubscription)) { FirstApprovalView() }
        else { content.modifier(PendingEntrySync(account: store.localAccount, store: store)) }
    }
}

/// Not `.task(id:)`: a change mid-flight would cancel the request being sent.
private struct PendingEntrySync: ViewModifier {
    @ObservedObject var account: LocalAccount
    @ObservedObject var store: AppStore

    func body(content: Content) -> some View {
        let trigger = LocalAccount.EntryTrigger(server: store.serverURL, bodyReady: store.bodyReady, live: account.hasLiveContract,
                                                own: account.hasOwnStoreContract, add: account.hasPendingAdd, entry: account.hasPendingEntry)
        content.onChange(of: trigger, initial: true) { Task { await account.resumePendingEntry(for: store) } }
    }
}

struct FirstApprovalView: View {
    @EnvironmentObject private var store: AppStore

    var body: some View { Content(account: store.localAccount) }

    private struct Content: View {
        @ObservedObject var account: LocalAccount
        @EnvironmentObject private var store: AppStore
        @ObservedObject private var offer = MonthlyOffer.shared
        @State private var joining = false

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
        }

        /// Layer 1 and 2 (contract 1.74 11.12): a pure two-choice screen. No Apple or Google sign-in stands before the start button, and no device or subscription management lives here (Settings).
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
                        .buttonStyle(.bellPrimary).controlSize(.large)
                        .disabled(account.busy).accessibilityIdentifier("first-screen-start")
                    if let notice = offer.notice {
                        Text(notice).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                            .lineLimit(1).minimumScaleFactor(0.6)
                            .accessibilityIdentifier("first-screen-free-period")
                    }
                    Button { joining = true } label: { Text("他の端末から参加する").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered).controlSize(.large)
                        .disabled(account.busy).accessibilityIdentifier("first-screen-join")
                    // 1.75: the two choices stand together; the footnote, the status and the links come below both.
                    VStack(alignment: .leading, spacing: 2) {
                        Text(LocalAccount.dataNotice)
                        Text(LocalAccount.subscriptionNotice)
                    }
                    .font(.footnote).foregroundStyle(BellTheme.muted).accessibilityIdentifier("first-screen-footnote")
                    status
                    // Secondary, below the two choices and their footnote (login-billing 1.76 11.12, Mint 2026-12-27).
                    VStack(spacing: 6) {
                        Button { account.setRemovedByParent(false); store.continuesWithoutSubscription = true } label: {
                            Text("まずは無料でサーバー接続・初期設定に進む").multilineTextAlignment(.center).frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered).accessibilityIdentifier("first-screen-free-start")
                        Text("サーバー導入ガイド・案内役との初期設定・閲覧・書き出しは無料です")
                            .font(.footnote).foregroundStyle(BellTheme.muted).multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity).padding(.top, 10)
                    legalLinks
                    if account.hasSignIn { AccountExitButtons(account: account).controlSize(.small) }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(20).bellCard()
            }
        }

        private var status: some View { AccountStatusLines(account: account, prefix: "first-screen") }
        private var legalLinks: some View { LegalLinks() }

        /// Layer 2 (1.75): pure Apple / Google / Back; the parent hand-over lives only in Settings. The child picks Apple or Google; one tap makes the single request (it signs in once itself) and shows the QR.
        @ViewBuilder private var joinChoice: some View {
            VStack(alignment: .leading, spacing: 14) {
                Text(LocalAccount.signInGuidance).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                    .accessibilityIdentifier("first-screen-join-guidance")
                Button { Task { await account.showRequest("apple", handOver: false) } } label: { Text("Appleでサインイン").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).tint(.black).controlSize(.large)
                    .disabled(account.busy).accessibilityIdentifier("first-screen-join-apple")
                if account.offersGoogle {
                    Button { Task { await account.showRequest("google", handOver: false) } } label: { Text("Googleでサインイン").frame(maxWidth: .infinity) }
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
                    Text("\(request.expiresAt.formatted(Date.FormatStyle(locale: AppLanguage.locale).hour(.defaultDigits(amPM: .omitted)).minute(.twoDigits))) まで有効")
                        .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
                ChildBoundCodeView(initialCode: request.code, boundCode: account.boundCode, hint: JoinCodeWords.ownHint).id(request.qr)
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
        if let error = account.errorText { Text(error).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.danger).accessibilityIdentifier("\(prefix)-error") }
    }
}

struct LegalLinks: View {
    var body: some View {
        HStack(spacing: 16) {
            Link("利用規約", destination: AppLanguage.sitePage(BillingStore.configuration.termsUrl))
            Link("プライバシー方針", destination: AppLanguage.sitePage(BillingStore.configuration.privacyPolicyUrl))
            Link("サポート", destination: AppLanguage.sitePage(BillingStore.configuration.supportUrl))
        }.font(.footnote)
    }
}

extension LocalAccount {
    /// The entry the product starts once this device is paid: with a server it asks the server, with none it stops at the key.
    func openEntry(for store: AppStore) async throws {
        guard let body = store.serverURL else { setEntryPending(true); return }
        do { try await makeRegisteredDeviceRecovery(for: body, cookieStorage: store.api.cookieStorage).openEntry() }
        catch { setEntryPending(true); throw error }
        setEntryPending(false)
    }
}
