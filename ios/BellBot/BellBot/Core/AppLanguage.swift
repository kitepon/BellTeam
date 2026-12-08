import Foundation

/// The in-app display language. nil means "System": follow the OS. Any other value is one of `supported`.
/// A choice is kept in UserDefaults, written to AppleLanguages (the OS applies it at the next launch) and sent as Accept-Language.
enum AppLanguage {
    static let storageKey = "bellteam.appLanguage"
    /// config/i18n-locales.json, apple ids, in file order.
    static let supported = ["ja","en","zh-Hans","zh-Hant","ko","es","es-419","fr","fr-CA","de","it","pt-BR","pt-PT","nl","ru","uk","pl","tr","vi","th","id","ms","hi","bn","ta","te","mr","gu","kn","ml","pa","ca","cs","da","el","fi","hr","hu","nb","ro","sk","sl","sv"]

    static func selected(_ defaults: UserDefaults = .standard) -> String? {
        defaults.string(forKey: storageKey).flatMap { supported.contains($0) ? $0 : nil }
    }

    static func select(_ id: String?, _ defaults: UserDefaults = .standard) {
        guard let id, supported.contains(id) else {
            defaults.removeObject(forKey: storageKey)
            defaults.removeObject(forKey: "AppleLanguages")
            return
        }
        defaults.set(id, forKey: storageKey)
        defaults.set([id], forKey: "AppleLanguages")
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
