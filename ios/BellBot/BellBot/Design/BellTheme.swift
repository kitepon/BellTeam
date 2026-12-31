import SwiftUI

enum BellTheme {
    static let ink = Color(red: 0.13, green: 0.16, blue: 0.24)
    /// Light-mode text colours are >= 4.5:1 on canvas, violetLight and white; dark mode keeps the system look.
    private static func text(_ light: (Double, Double, Double), dark: UIColor) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? dark : UIColor(red: light.0, green: light.1, blue: light.2, alpha: 1) })
    }
    static let muted = text((0.36, 0.38, 0.46), dark: UIColor(red: 0.62, green: 0.64, blue: 0.72, alpha: 1))
    static let warning = text((0.66, 0.30, 0.0), dark: .systemOrange)
    static let danger = text((0.75, 0.10, 0.10), dark: .systemRed)
    static let violetText = text((0.38, 0.28, 0.83), dark: UIColor(red: 0.70, green: 0.64, blue: 1.0, alpha: 1))
    static let success = text((0.0, 0.45, 0.18), dark: .systemGreen)
    static let mintText = text((0.04, 0.45, 0.38), dark: UIColor(red: 0.18, green: 0.70, blue: 0.62, alpha: 1))
    /// Profile section headings on their own 6% tint: >= 4.5:1 in both appearances, same hue as the system tint.
    static let headingBlue = text((0.0, 0.36, 0.78), dark: UIColor(red: 0.40, green: 0.69, blue: 1.0, alpha: 1))
    static let headingPink = text((0.76, 0.07, 0.27), dark: UIColor(red: 1.0, green: 0.45, blue: 0.56, alpha: 1))
    static let headingTeal = text((0.0, 0.42, 0.48), dark: .systemTeal)
    static let headingOrange = text((0.63, 0.29, 0.0), dark: .systemOrange)
    /// Badge fill: the tone at 13%, mixed opaquely with white in light mode so the surface below cannot lower the contrast.
    static func pill(_ tint: Color) -> Color {
        Color(UIColor { traits in
            let color = UIColor(tint).resolvedColor(with: traits)
            if traits.userInterfaceStyle == .dark { return color.withAlphaComponent(0.13) }
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            color.getRed(&r, green: &g, blue: &b, alpha: &a)
            return UIColor(red: 1 - 0.13 * (1 - r), green: 1 - 0.13 * (1 - g), blue: 1 - 0.13 * (1 - b), alpha: 1)
        })
    }
    static let violet = Color(red: 0.38, green: 0.28, blue: 0.83)
    static let violetLight = Color(red: 0.91, green: 0.88, blue: 1.0)
    static let mint = Color(red: 0.18, green: 0.70, blue: 0.62)
    static let canvas = Color(red: 0.974, green: 0.971, blue: 0.985)
    static let line = Color(red: 0.90, green: 0.89, blue: 0.94)

    /// A white glyph on these system tints is under 4.5:1, so their tiles use a darker solid of the same hue.
    static func iconTile(_ tint: Color) -> AnyShapeStyle {
        switch tint {
        case .orange: AnyShapeStyle(Color(red: 0.71, green: 0.33, blue: 0.04))
        case .brown: AnyShapeStyle(Color(red: 0.49, green: 0.33, blue: 0.23))
        case .cyan: AnyShapeStyle(Color(red: 0.05, green: 0.45, blue: 0.56))
        case .gray: AnyShapeStyle(Color(red: 0.36, green: 0.38, blue: 0.46))
        default: AnyShapeStyle(tint.gradient)
        }
    }
    /// An empty field's example words, readable where the system placeholder is not (>= 4.5:1).
    static func prompt(_ words: LocalizedStringKey) -> Text { Text(words).foregroundStyle(muted) }
    static func prompt(verbatim words: String) -> Text { Text(words).foregroundStyle(muted) }

    #if targetEnvironment(macCatalyst)
    static let messageFontSize: CGFloat = 18
    static let inputFontSize: CGFloat = 18
    static let listNameFontSize: CGFloat = 16
    static let listDetailFontSize: CGFloat = 14
    static let conversationLabelFontSize: CGFloat = 14
    static let peerMessageFontSize: CGFloat = 18
    static let secondaryFont = Font.system(size: 14)
    static let controlsFont = Font.system(size: 16)
    static let profileTitleFont = Font.system(size: 20)
    static let profileMemberFont = Font.system(size: 16)
    static let messageHelperFont = Font.system(size: 14)
    static let detailFont = Font.system(size: 14)
    static var profileBodyFont: UIFont { .systemFont(ofSize: 18) }
    #else
    static let messageFontSize: CGFloat = 15.5
    static let inputFontSize: CGFloat = 16
    static let listNameFontSize: CGFloat = 13
    static let listDetailFontSize: CGFloat = 11
    static let conversationLabelFontSize: CGFloat = 12
    static let peerMessageFontSize: CGFloat = 17
    static let secondaryFont = Font.caption
    static let controlsFont = Font.body
    static let profileTitleFont = Font.title3
    static let profileMemberFont = Font.callout
    static let messageHelperFont = Font.footnote
    static let detailFont = Font.subheadline
    static var profileBodyFont: UIFont { .preferredFont(forTextStyle: .callout) }
    #endif

    static func accent(_ name: String) -> Color {
        switch name {
        case "rose": Color(red: 0.91, green: 0.42, blue: 0.58)
        case "indigo": Color(red: 0.27, green: 0.35, blue: 0.76)
        case "sky": Color(red: 0.28, green: 0.63, blue: 0.89)
        case "mint": mint
        case "amber": Color(red: 0.91, green: 0.62, blue: 0.28)
        default: violet
        }
    }
}

struct BellBackground: View {
    var body: some View {
        ZStack {
            BellTheme.canvas
            LinearGradient(
                colors: [BellTheme.violetLight.opacity(0.75), BellTheme.canvas, .white],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            Circle()
                .fill(BellTheme.violet.opacity(0.08))
                .frame(width: 380, height: 380)
                .blur(radius: 65)
                .offset(x: 170, y: -330)
        }
        .ignoresSafeArea()
    }
}

struct AvatarView: View {
    let name: String
    let avatar: String
    let color: Color
    let size: CGFloat
    var isRoom = false

    private var portrait: UIImage? {
        AvatarPortraitCache.image(for: avatar)
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.31, style: .continuous)
                .fill(LinearGradient(colors: [color.opacity(0.73), color], startPoint: .topLeading, endPoint: .bottomTrailing))
            if let portrait {
                Image(uiImage: portrait)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipped()
            } else if isRoom {
                Image(systemName: "person.3.fill")
                    .font(.system(size: size * 0.37, weight: .semibold))
                    .foregroundStyle(.white)
            } else {
                Text(String(name.prefix(1)))
                    .font(.system(size: size * 0.42, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.31, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: size * 0.31, style: .continuous).strokeBorder(.white.opacity(0.7), lineWidth: 1))
    }
}

enum AvatarPortraitCache {
    private static let images = NSCache<NSString, UIImage>()

    static func image(for avatar: String) -> UIImage? {
        guard avatar.hasPrefix("data:image/"), let comma = avatar.firstIndex(of: ",") else { return nil }
        let key = avatar as NSString
        if let cached = images.object(forKey: key) { return cached }
        guard let data = Data(base64Encoded: String(avatar[avatar.index(after: comma)...])),
              let image = UIImage(data: data) else { return nil }
        images.setObject(image, forKey: key)
        return image
    }
}

@MainActor
/// A list of names read aloud or shown inline: Japanese keeps its historical joiner, other languages follow the OS list style.
enum ListJoiner { case comma, dot }
extension Array where Element == String {
    func listJoined(_ joiner: ListJoiner = .comma) -> String {
        if AppLanguage.isJapanese { return joined(separator: joiner == .dot ? "・" : "、") }
        return { let f = ListFormatter(); f.locale = AppLanguage.locale; return f.string(from: self) ?? joined(separator: ", ") }()
    }
}

enum BellDate {
    private static let parsed = NSCache<NSString, NSDate>()
    private static let precise: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let standard = ISO8601DateFormatter()

    static func parse(_ value: String) -> Date? {
        let key = value as NSString
        if let cached = parsed.object(forKey: key) { return cached as Date }
        guard let date = precise.date(from: value) ?? standard.date(from: value) else { return nil }
        parsed.setObject(date as NSDate, forKey: key)
        return date
    }

    static func short(_ value: String?) -> String {
        guard let value, let date = parse(value) else { return "" }
        if Calendar.current.isDateInToday(date) { return date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLanguage.locale)) }
        if Calendar.current.isDateInYesterday(date) { return String(localized: "昨日") }
        return date.formatted(.dateTime.locale(AppLanguage.locale).month(.abbreviated).day())
    }
}

/// Form section header: Mac gets a readable 13 pt (Mac form headers are 10–11 pt and ignore Dynamic Type); iPhone/iPad keep the system look.
struct BellSectionHeader: View {
    let title: String
    init(_ title: String) { self.title = title }

    var body: some View {
        #if targetEnvironment(macCatalyst)
        Text(title).font(.system(size: 13, weight: .semibold)).foregroundStyle(BellTheme.muted)
        #else
        Text(title).foregroundStyle(BellTheme.muted)
        #endif
    }
}

extension View {
    /// Mac: editing sheets open large (at least 720 wide, nearly the window's height) instead of a small fixed box.
    @ViewBuilder func bellEditorSheet() -> some View {
        #if targetEnvironment(macCatalyst)
        if #available(macCatalyst 18.0, *) {
            frame(minWidth: 720, idealWidth: 820, minHeight: 540, idealHeight: 680).presentationSizing(.fitted)
        } else {
            frame(minWidth: 720, idealWidth: 820, minHeight: 540, idealHeight: 680)
        }
        #else
        self
        #endif
    }

    func bellCard() -> some View {
        self
            .background(.white.opacity(0.91), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(BellTheme.line.opacity(0.65)))
            .shadow(color: BellTheme.ink.opacity(0.035), radius: 16, y: 8)
    }
}

/// The colour of a state in the one settings vocabulary (docs/architecture/modules/apple/settings-user-flow.md §3).
enum SettingsTone: Equatable {
    case gray, green, violet, orange, red

    var color: Color {
        switch self {
        case .gray: BellTheme.muted
        case .green: BellTheme.success
        case .violet: BellTheme.violetText
        case .orange: BellTheme.warning
        case .red: BellTheme.danger
        }
    }
}

/// A state as a coloured capsule, optionally with an icon. The one badge of the app's settings: every state word
/// (認証済み・未設定・失敗・つながる・動作中…) is shown with it, never as a bare coloured word.
struct BellBadge: View {
    let text: String
    let tone: SettingsTone
    var symbol: String? = nil
    /// On a violet selection fill: white on a darkened capsule stays above 4.5:1.
    var onSelection = false

    var body: some View {
        Group {
            if let symbol { Label(text, systemImage: symbol) } else { Text(text) }
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(onSelection ? .white : tone.color)
        // A Form row's own label style drops the title; keep both in every host.
        .labelStyle(.titleAndIcon)
        .lineLimit(1).fixedSize()
        .padding(.horizontal, 9).padding(.vertical, 3)
        .background(onSelection ? Color.black.opacity(0.25) : BellTheme.pill(tone.color), in: Capsule())
        .accessibilityElement(children: .combine)
    }
}

/// The one primary button, drawn explicitly: violet with white text, a lighter violet when it cannot be pressed.
/// borderedProminent follows the window's key state and turns gray on an inactive Mac window; the main action must never look disabled.
struct BellPrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 11).padding(.horizontal, 16)
            .background(BellTheme.violet.opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.38),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

extension ButtonStyle where Self == BellPrimaryButtonStyle {
    static var bellPrimary: BellPrimaryButtonStyle { BellPrimaryButtonStyle() }
}
