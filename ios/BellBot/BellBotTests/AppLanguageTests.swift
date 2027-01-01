import XCTest
@testable import BellBot

@MainActor final class AppLanguageTests: XCTestCase {
    private var suite = ""

    private func defaults() -> UserDefaults {
        suite = "AppLanguageTests-\(UUID().uuidString)"
        let name = suite
        let defaults = UserDefaults(suiteName: name)!
        addTeardownBlock { defaults.removePersistentDomain(forName: name) }
        return defaults
    }

    func testSupportedListIs43UniqueLocalesWithJapaneseFirst() {
        XCTAssertEqual(AppLanguage.supported.count, 43)
        XCTAssertEqual(Set(AppLanguage.supported).count, 43)
        XCTAssertEqual(AppLanguage.supported.first, "ja")
    }

    func testAutonymsAreInTheirOwnLanguage() {
        XCTAssertEqual(AppLanguage.autonym("ja"), "日本語")
        XCTAssertEqual(AppLanguage.autonym("ko"), "한국어")
        XCTAssertEqual(AppLanguage.autonym("de"), "Deutsch")
        XCTAssertTrue(AppLanguage.autonym("zh-Hans").contains("中文"))
        XCTAssertTrue(AppLanguage.supported.allSatisfy { !AppLanguage.autonym($0).isEmpty })
    }

    func testSelectingStoresAndAppliesTheLanguageAndSystemClearsIt() {
        let store = defaults()
        XCTAssertNil(AppLanguage.selected(store))
        AppLanguage.select("de", store)
        XCTAssertEqual(AppLanguage.selected(store), "de")
        XCTAssertEqual(store.persistentDomain(forName: suite)?["AppleLanguages"] as? [String], ["de"])
        AppLanguage.select(nil, store)
        XCTAssertNil(AppLanguage.selected(store))
        XCTAssertNil(store.persistentDomain(forName: suite)?["AppleLanguages"])
    }

    func testPickingALanguageChangesRunningStringsAtOnceAndSystemRestoresThem() {
        addTeardownBlock { @MainActor in AppLanguage.select(nil) }
        let before = LiveLanguage.shared.revision
        AppLanguage.select("en")
        XCTAssertEqual(String(localized: "言語"), "Language")
        XCTAssertEqual(AppLanguage.locale.identifier, "en")
        XCTAssertEqual(LiveLanguage.shared.revision, before + 1)
        AppLanguage.select("de")
        XCTAssertEqual(String(localized: "言語"), "Sprache")
        AppLanguage.select("ja")
        XCTAssertEqual(String(localized: "言語"), "言語")
        XCTAssertTrue(AppLanguage.isJapanese)
    }

    func testSitePagesAreEnglishForEveryLanguageButJapanese() {
        let config = BillingStore.configuration
        let pages = [config.termsUrl, config.privacyPolicyUrl, config.supportUrl]
        XCTAssertEqual(pages.map { AppLanguage.sitePage($0, shown: "ja") }, pages)
        let english = ["https://kitepon.dev/en/apps/bellteam/terms/", "https://kitepon.dev/en/apps/bellteam/privacy/", "https://kitepon.dev/en/support/"]
        for language in AppLanguage.supported where language != "ja" {
            XCTAssertEqual(pages.map { AppLanguage.sitePage($0, shown: language).absoluteString }, english, language)
        }
        addTeardownBlock { @MainActor in AppLanguage.select(nil) }
        AppLanguage.select("de")
        XCTAssertEqual(AppLanguage.sitePage(config.supportUrl).absoluteString, english[2])
        AppLanguage.select("ja")
        XCTAssertEqual(AppLanguage.sitePage(config.supportUrl), config.supportUrl)
    }

    func testRoomHeaderCountsMembersWithPlurals() {
        addTeardownBlock { @MainActor in AppLanguage.select(nil) }
        AppLanguage.select("en")
        XCTAssertEqual(String(localized: "\(1)人のルーム"), "1 member")
        XCTAssertEqual(String(localized: "\(3)人のルーム"), "3 members")
        AppLanguage.select("ru")
        XCTAssertEqual(String(localized: "\(2)人のルーム"), "2 участника")
        XCTAssertEqual(String(localized: "\(5)人のルーム"), "5 участников")
        AppLanguage.select("ja")
        XCTAssertEqual(String(localized: "\(3)人のルーム"), "3人のルーム")
    }

    func testAnUnsupportedValueIsIgnored() {
        let store = defaults()
        store.set("xx", forKey: AppLanguage.storageKey)
        XCTAssertNil(AppLanguage.selected(store))
        AppLanguage.select("xx", store)
        XCTAssertNil(store.string(forKey: AppLanguage.storageKey))
    }
}
