using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

// login-billing 1.60 (Mint's ruling, F11): the paste box of the waiting QR screen. The pasted text goes to the library's TakeAsync untouched (the lbr1 form is never parsed here); the request's own wait ends as if taken.
// take returns the error code of a refusal (a LoginBillingException or LocalOutcome.Refused), or null when the reply was taken.
internal static class ReturnLinkBox
{
    public static Control Create(Func<string, Task<string?>> take)
    {
        var column = new StackPanel { Spacing = 6, Margin = new Thickness(0, 12, 0, 0) };
        column.Children.Add(Text(LinuxStrings.ReturnLinkBox_Label, 13, Ink));
        var box = new TextBox { PlaceholderText = LinuxStrings.ReturnLinkBox_Hint, FontSize = 14, TextWrapping = TextWrapping.NoWrap };
        Avalonia.Automation.AutomationProperties.SetName(box, LinuxStrings.ReturnLinkBox_Hint); Avalonia.Input.TextInput.TextInputOptions.SetContentType(box, Avalonia.Input.TextInput.TextInputContentType.Url); Avalonia.Input.TextInput.TextInputOptions.SetAutoCapitalization(box, false);
        var go = Capsule(LinuxStrings.ReturnLinkBox_Take, Fill, Ink, 12, 14, new Thickness(16, 10)); go.HorizontalAlignment = HorizontalAlignment.Left;
        var result = new StackPanel();
        go.Click += async (_, _) =>
        {
            var pasted = (box.Text ?? "").Trim();   // read at the press, not from TextChanged
            if (pasted.Length == 0) return;
            go.IsEnabled = false; result.Children.Clear();
            var spin = new ProgressBar { IsIndeterminate = true, Width = 72, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 6, 0, 0) }; result.Children.Add(spin);   // 1.73: a spinner while the library checks the reply
            try { if (await take(pasted) is { } refused) result.Children.Add(Banner(LocalFormText.Failure(refused))); }
            catch (Exception error) { result.Children.Add(Banner(error.Message)); }   // the cards turn the library's refusals into a code; anything else is shown as it is
            result.Children.Remove(spin); go.IsEnabled = true;
        };
        column.Children.Add(box); column.Children.Add(go); column.Children.Add(result);
        return column;
    }
}
