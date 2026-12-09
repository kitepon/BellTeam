using Avalonia.Controls;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

internal sealed class ClaudeLimitResetWindow : EditorWindow
{
    internal bool? Available { get; private set; }

    public ClaudeLimitResetWindow(HarnessAccountsApi api, AccountSlot slot, ObservedAccountLimit[] observed, CancellationToken parent, string harness = "claude", string? harnessName = null)
        : base(harness switch
        {
            "claude" => LinuxStrings.ClaudeLimitReset_Title(AccountText.SlotName(slot.Slot)),
            "antigravity" => LinuxStrings.AntigravityLimitReset_Title,
            _ => $"{harnessName ?? harness} · {AccountText.SlotName(slot.Slot)}"
        }, parent)
    {
        Height = 440;
        MinHeight = 340;
        Heading(Title!);
        var notice = Text(harness switch
        {
            "claude" => LinuxStrings.ClaudeLimitReset_Confirm,
            "antigravity" => LinuxStrings.AntigravityLimitReset_Confirm,
            _ => LinuxStrings.AccountLimits_Confirm
        }, 14, Ink);
        var limits = Text(Describe(slot.Limits), 13, Muted);
        notice.TextWrapping = limits.TextWrapping = TextWrapping.Wrap;
        Body.Children.Add(notice);
        Body.Children.Add(limits);
        SaveButton.Content = LinuxStrings.ClaudeLimitReset_Action;
        SaveAction = async () =>
        {
            var result = await api.ResetLimitsAsync(slot.Slot, observed, Token, harness);
            Token.ThrowIfCancellationRequested();
            Available = result is not null;
            Saved = true;
            if (result is null)
            {
                notice.Text = LinuxStrings.ClaudeLimitReset_Unavailable;
                return false;
            }
            notice.Text = result.ClearedScopes.Length == 0
                ? LinuxStrings.ClaudeLimitReset_NoChange
                : LinuxStrings.ClaudeLimitReset_Cleared(result.ClearedScopes.Length);
            limits.Text = Describe(result.Limits);
            return false;
        };
    }

    private static string Describe(AccountLimit[] limits)
    {
        if (limits.Length == 0) return LinuxStrings.ClaudeLimitReset_None;
        return string.Join('\n', limits.Select(AccountText.ScopedLimitText));
    }
}
