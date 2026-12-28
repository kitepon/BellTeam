using System.Globalization;
using System.Text.Json;

namespace BellTeam.Core;

// GET /api/subscription (src/subscriptions.mjs status()). Error is the server's { code, status, message } object when the last check failed.
public sealed record SubscriptionState
{
    public bool Entitled { get; init; }
    public string State { get; init; } = "";
    public string? Source { get; init; }
    public bool IsTrial { get; init; }
    public DateTimeOffset? ValidUntil { get; init; }
    public bool AutoRenewing { get; init; }
    // a389: the stores that still bill this server ("apple" | "stripe" | "google"), and whether a purchase may be offered. An absent field reads as "no purchase" (billing-client-contract rule 6).
    public string[] BillingSources { get; init; } = [];
    public bool CanPurchase { get; init; }
    public string? AccessMode { get; init; }
    public bool SetupComplete { get; init; }
    public JsonElement? Error { get; init; }
    // a485 7e: the server's own entitlement, "active" | "none" | "unknown"; an older server has no field.
    public string? EntitlementState { get; init; }
}
public sealed record SubscriptionResponse { public required SubscriptionState Subscription { get; init; } }

public sealed class SubscriptionApi(BellApi api)
{
    public async Task<SubscriptionState> GetAsync(CancellationToken token = default) => (await api.GetAsync<SubscriptionResponse>("/api/subscription", token)).Subscription;
    // a485 7e (Tronie): only "none" shows the paywall. A server without the field, "active", "unknown" and a failed read all show the app: the paywall is the server's answer, never a guess.
    public async Task<bool> PaywalledAsync(CancellationToken token = default)
    {
        try { return (await GetAsync(token)).EntitlementState == "none"; }
        catch (Exception) when (!token.IsCancellationRequested) { return false; }
    }
    public async Task<SubscriptionState> RefreshAsync(CancellationToken token = default) => (await api.PostAsync<SubscriptionResponse>("/api/subscription/refresh", new { }, token)).Subscription;
}

// The words of the purchase entry on the 利用と課金 page, the same on Web, Windows and Linux.
public static class SubscriptionText
{
    // a485/a486 7e (Owner 2026-11-22): shown instead of the native app when the server's entitlement is "none"; there is no browser version.
    public static string Paywall  => CoreStrings.Subscription_Paywall_1;
    public static string Start  => CoreStrings.Subscription_Start_1;
    public static string FreeMonth  => CoreStrings.Subscription_FreeMonth_1;
    public static string Unavailable(string store) => CoreStrings.Subscription_Unavailable_1(store);
    public static string Active(string store) => CoreStrings.Subscription_Active_1(store);
    // The server's subscription source ("apple" | "stripe" | "google") as the store name on a row.
    public static string? StoreOf(string? source) => source switch { "apple" => "App Store", "stripe" => "Stripe", "google" => "Google Play", _ => null };
    public static string Manage  => CoreStrings.Subscription_Manage_1;
    // Shown on the active row while the subscription is cancelled but paid up to validUntil; it is undone through the manage button, never by a second purchase.
    public static string NotRenewingRow(DateTimeOffset until) => CoreStrings.Subscription_NotRenewingRow_1(until.ToLocalTime().ToString(CoreStrings.Subscription_DateFormat, System.Globalization.CultureInfo.CurrentUICulture));
    public static string Verify  => CoreStrings.Subscription_Verify_1;
    public static string Recheck  => CoreStrings.StoreAccount_Refresh_1;
    // a485 (Bready's final wording): where the server has no live contract or is not logged in, no app buys anything here.
    public static string BuyOnApple  => CoreStrings.Subscription_BuyOnApple_1;
    public static string Trial  => CoreStrings.Subscription_Trial_1;
    public static string ValidUntil(DateTimeOffset value) => CoreStrings.Subscription_ValidUntil_2(value.ToLocalTime().ToString(CoreStrings.GoalModels_Date_1, CultureInfo.CurrentUICulture));
    // The state lines of a plan that is active: expiry, then the trial note when it applies (the non-renewing line sits on the source's row: NotRenewingRow).
    public static IEnumerable<string> StateLines(SubscriptionState state)
    {
        if (!state.Entitled) yield break;
        if (state.ValidUntil is { } until) yield return ValidUntil(until);
        if (state.IsTrial) yield return Trial;
    }
}
