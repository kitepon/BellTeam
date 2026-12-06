import SwiftUI

/// The purchase-time warning of contract 1.69 11.13 (rule 1): always on screen above a 購読する button, so it is read before the store sheet opens.
struct PurchaseWarningView: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(LocalAccount.PurchaseWarning.title, systemImage: "exclamationmark.triangle.fill").font(.subheadline.weight(.semibold)).foregroundStyle(BellTheme.warning)
            Text(LocalAccount.PurchaseWarning.lost)
            Text(LocalAccount.PurchaseWarning.privacy)
            Text(LocalAccount.PurchaseWarning.child).fontWeight(.semibold)
            Text(LocalAccount.PurchaseWarning.replace)
            Text(LocalAccount.PurchaseWarning.renewal).fontWeight(.semibold)
        }
        .font(BellTheme.secondaryFont).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine).accessibilityIdentifier("purchase-warning")
    }
}
