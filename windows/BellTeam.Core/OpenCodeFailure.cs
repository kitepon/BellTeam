namespace BellTeam.Core;

// opencode-seat.md "Failures". Unknown or missing code: null, and the row keeps the server's text.
public static class OpenCodeFailure
{
    public static string? Text(string? code) => code switch
    {
        // The second name of a pair is what rows saved before the commercial release carry.
        "OPENCODE_PLAN_NOT_ELIGIBLE" or "OPENCODE_TRIAL_ENDED" => CoreStrings.OpenCodeFailure_PlanNotEligible,
        "OPENCODE_ALLOWANCE_USED" => CoreStrings.OpenCodeFailure_AllowanceUsed,
        "OPENCODE_SIGN_IN_EXPIRED" => CoreStrings.OpenCodeFailure_SignInExpired(CoreStrings.SettingsStatus_Title_2),
        "OPENCODE_NOT_SIGNED_IN" => CoreStrings.OpenCodeFailure_NotSignedIn(CoreStrings.SettingsStatus_Title_2),
        "OPENCODE_API_LIMIT_USED" or "OPENCODE_CREDIT_USED" => CoreStrings.OpenCodeFailure_ApiLimitUsed,
        "OPENCODE_API_KEY_PROBLEM" or "OPENCODE_KEY_PROBLEM" => CoreStrings.OpenCodeFailure_ApiKeyProblem,
        "OPENCODE_RATE_LIMITED" => CoreStrings.OpenCodeFailure_RateLimited,
        "OPENCODE_API_KEY_OFF" or "OPENCODE_CREDIT_OFF" => CoreStrings.OpenCodeFailure_ApiKeyOff,
        _ => null
    };
}
