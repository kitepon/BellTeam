import SwiftUI

/// The in-app display language. nil means "System": follow the OS. Any other value is one of `supported`.
/// A choice is kept in UserDefaults, written to AppleLanguages (so the next launch starts in it too), applied to the running app at once
/// (`LiveBundle` answers every string lookup from the chosen .lproj; `LiveLanguage` rebuilds the screens) and sent as Accept-Language.
enum AppLanguage {
    static let storageKey = "bellteam.appLanguage"
    /// config/i18n-locales.json, apple ids, in file order.
    static let supported = ["ja","en","zh-Hans","zh-Hant","ko","es","es-419","fr","fr-CA","de","it","pt-BR","pt-PT","nl","ru","uk","pl","tr","vi","th","id","ms","hi","bn","ta","te","mr","gu","kn","ml","pa","ca","cs","da","el","fi","hr","hu","nb","ro","sk","sl","sv"]

    static func selected(_ defaults: UserDefaults = .standard) -> String? {
        defaults.string(forKey: storageKey).flatMap { supported.contains($0) ? $0 : nil }
    }

    @MainActor static func select(_ id: String?, _ defaults: UserDefaults = .standard) {
        if let id, supported.contains(id) {
            defaults.set(id, forKey: storageKey)
            defaults.set([id], forKey: "AppleLanguages")
        } else {
            defaults.removeObject(forKey: storageKey)
            defaults.removeObject(forKey: "AppleLanguages")
        }
        if defaults === UserDefaults.standard { applyLive() }
    }

    /// The language the screens use now: the choice, or the OS language while "System".
    static var locale: Locale { selected().map { Locale(identifier: $0) } ?? .current }
    static var isJapanese: Bool { locale.language.languageCode?.identifier == "ja" }

    /// The language the screens really show: the pick, or the localization the bundle chose at launch.
    static var shown: String { selected() ?? Bundle.main.preferredLocalizations.first ?? "ja" }

    /// A kitepon.dev page for the shown language: Japanese at the address as given, every other language under /en/ (no other exists).
    static func sitePage(_ url: URL, shown: String = AppLanguage.shown) -> URL {
        guard Locale(identifier: shown).language.languageCode?.identifier != "ja" else { return url }
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        parts.path = "/en" + parts.path
        return parts.url!
    }

    /// Points string lookups at the chosen .lproj and tells the screens to rebuild. Called at launch and on every pick.
    @MainActor static func applyLive() {
        LiveBundle.install(selected())
        LiveLanguage.shared.revision += 1
    }

    /// The language's own name in its own language (日本語, Deutsch, 简体中文 ...).
    static func autonym(_ id: String) -> String {
        let locale = Locale(identifier: id)
        return (locale.localizedString(forIdentifier: id) ?? id).localizedCapitalized(with: locale)
    }
}

private extension String {
    func localizedCapitalized(with locale: Locale) -> String { prefix(1).uppercased(with: locale) + dropFirst() }
}

extension String {
    /// Shadows Foundation's `String(localized:)` for the whole app: the stock one reads the launch language and ignores a pick made while running.
    init(localized value: String.LocalizationValue) {
        self.init(localized: value, bundle: LiveBundle.chosenOrMain, locale: AppLanguage.locale)
    }
}

/// Bundle.main with the chosen language's .lproj answering every lookup (String(localized:), Text, NSLocalizedString), so a pick needs no relaunch.
final class LiveBundle: Bundle, @unchecked Sendable {
    nonisolated(unsafe) private static var chosen: Bundle?
    static var chosenOrMain: Bundle { chosen ?? .main }

    static func install(_ id: String?) {
        if !(object_getClass(Bundle.main) === LiveBundle.self) { object_setClass(Bundle.main, LiveBundle.self) }
        // The OS language while "System": lookups fall through to the normal path.
        chosen = id.flatMap { id in
            Bundle.main.localizations.first { $0.caseInsensitiveCompare(id) == .orderedSame }
                .flatMap { Bundle.main.path(forResource: $0, ofType: "lproj") }.flatMap(Bundle.init(path:))
        }
    }

    override func localizedString(forKey key: String, value: String?, table tableName: String?) -> String {
        guard let chosen = Self.chosen else { return super.localizedString(forKey: key, value: value, table: tableName) }
        return chosen.localizedString(forKey: key, value: value, table: tableName)
    }
}

/// Every screen is rebuilt when the revision changes, with the chosen locale in the environment.
@MainActor final class LiveLanguage: ObservableObject {
    static let shared = LiveLanguage()
    @Published var revision = 0
}

private struct LiveLanguageModifier: ViewModifier {
    @ObservedObject private var live = LiveLanguage.shared

    func body(content: Content) -> some View {
        content.environment(\.locale, AppLanguage.locale).id(live.revision)
    }
}

extension View {
    func liveLanguage() -> some View { modifier(LiveLanguageModifier()) }
}
