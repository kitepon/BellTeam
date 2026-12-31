namespace BellTeam.Core;

// The eight codes of the opencode-harness contract. Unknown or missing: null, and the row keeps the server's text.
public static class OpenCodeFailure
{
    public static string? Text(string? code) => code switch
    {
        "OPENCODE_TRIAL_ENDED" => CoreStrings.OpenCodeFailure_TrialEnded,
        "OPENCODE_ALLOWANCE_USED" => CoreStrings.OpenCodeFailure_AllowanceUsed,
        "OPENCODE_SIGN_IN_EXPIRED" => CoreStrings.OpenCodeFailure_SignInExpired(CoreStrings.SettingsStatus_Title_2),
        "OPENCODE_NOT_SIGNED_IN" => CoreStrings.OpenCodeFailure_NotSignedIn(CoreStrings.SettingsStatus_Title_2),
        "OPENCODE_CREDIT_USED" => CoreStrings.OpenCodeFailure_CreditUsed,
        "OPENCODE_KEY_PROBLEM" => CoreStrings.OpenCodeFailure_KeyProblem,
        "OPENCODE_RATE_LIMITED" => CoreStrings.OpenCodeFailure_RateLimited,
        "OPENCODE_CREDIT_OFF" => CoreStrings.OpenCodeFailure_CreditOff,
        _ => null
    };
}
