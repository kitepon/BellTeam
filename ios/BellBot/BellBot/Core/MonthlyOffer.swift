import StoreKit

/// F12: the App Store's own price and introductory-offer eligibility for the monthly product; no price is written into the app.
/// If the product cannot be loaded the price lines stay hidden (nothing is guessed).
@MainActor final class MonthlyOffer: ObservableObject {
    static let shared = MonthlyOffer()
    @Published private(set) var price: String?
    @Published private(set) var trialEligible = false
    private var period = ""
    private init() { Task { await load() } }

    func load() async {
        guard price == nil, let product = try? await Product.products(for: [BillingStore.configuration.productId]).first else { return }
        trialEligible = await product.subscription?.isEligibleForIntroOffer ?? false
        period = product.subscription.map { product.subscriptionPeriodUnitFormatStyle.format($0.subscriptionPeriod.unit) } ?? ""
        price = product.displayPrice
    }

    /// One line under Button 1 (contract 1.75 11.12): the free month only when this Apple Account is still eligible.
    var notice: String? {
        price.map { trialEligible ? String(localized: "最初の1か月無料、その後月\($0)（税込）") : "\($0) / \(period)" }
    }

    var purchaseTitle: String {
        guard let price, trialEligible else { return String(localized: "購読する") }
        return String(localized: "購読する（月\(price)・最初の1か月無料）")
    }
}
