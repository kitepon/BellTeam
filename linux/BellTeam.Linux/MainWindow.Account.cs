using Avalonia.Controls;
using BellTeam.Core;
using Kitepon.LoginBilling.Desktop;

namespace BellTeam.Linux;

public sealed partial class MainWindow
{
    // Layer 1 (the account) stands before the server only on a first start that is not entitled, with the free way in; a saved server opens at once (the guide chat, reading and export are free),
    // and AI use is gated at each use by Workspace.EnsureAiAsync (login-billing 1.76 D1.5), as on Windows. forceGate is the parent's revocation.
    public async Task StartAfterAccountAsync(string? savedServer, bool forceGate = false)
    {
        AccountDeletion.Run = DeleteAccountAsync;
        if (!forceGate && (!string.IsNullOrWhiteSpace(savedServer) || !AccountCheck())) { await Begin(savedServer); return; }
        ShowAccountGate(savedServer, preServer: !forceGate);
    }

    internal Func<bool> AccountCheck { get; set; } = NeedsAccount;   // a test stands in for the device's entitlement
    private void ShowAccountGate(string? savedServer, bool preServer)
    {
        (startupHost.Child as IDisposable)?.Dispose();
        startupScreen.Send(nameof(StartupPhase.Account));
        startupHost.Child = new LinuxAccountGate(() => _ = Begin(savedServer), () => _ = Begin(savedServer), preServer); startupHost.IsVisible = true;
    }

    // 「アカウントを削除」 (a540; Rapi's final table, Poli approved; docs/architecture/modules/apple/account-deletion.md): BellTeam holds nothing on any server, so the deletion is a local sign-out plus Approval Box's sign-out.
    // Order: both sign-outs first (each is tried; one that passed stays passed); if either fails nothing else is touched and the failure alone is shown; only when both passed the connection goes (tokens, window state, saved address)
    // and the first screen comes back under one result alert. It never stops the other devices.
    private async Task DeleteAccountAsync()
    {
        var failed = new DeletionFailures();
        if (approvalBox is { } box) try { await box.DeleteLocalAsync(); } catch (Exception error) { failed.Add(LinuxStrings.MainWindow_Account_DeleteAccountAsync_1, error, (error as LoginBillingException)?.Status ?? 0); }
        try { LinuxAccountStore.Local?.SignOutLocal(); } catch (Exception error) { failed.Add(LinuxStrings.MainWindow_Account_DeleteAccountAsync_2, error); }
        if (failed.Any) { ShowDeletionResult(AccountDeletionText.FailedTitle, failed.Text); return; }
        LinuxAccountStore.ForgetAdd();
        if (model.Server is { Length: > 0 } server && Uri.TryCreate(server, UriKind.Absolute, out _)) tokens.Clear(ServerOrigin.Parse(server));
        FileSessionTokenStore.DeleteAll(SettingsStore.UserDirectory);
        access?.SignOut();
        model.SignOut();
        settingsStore.Save(settingsStore.Load() with { ServerUrl = null });
        if (settingsPage is not null) ShowConversation();
        ShowDeletionResult(AccountDeletionText.ResultTitle, LinuxAccountCard.DoneText);
        await StartAfterAccountAsync(null);
    }

    private void ShowDeletionResult(string title, string body)
    {
        deletedLayer.Children.Clear();
        deletedLayer.Children.Add(FormKit.AlertFrame(title, body, () => deletedLayer.IsVisible = false, new AlertChoice(LinuxStrings.ApprovalsViews_NotUsable_1, Bold: true)));
        deletedLayer.IsVisible = true;
    }

    // The kept reply checked against this device's clock. Fail closed: a record the library cannot read pays nothing and lands on the gate.
    internal static bool NeedsAccount()
    {
        if (LinuxAccountStore.Local is not { } local) return false;
        try { return local.PaidUntil() is null; }
        catch (LoginBillingException) { return true; }
    }

    private Task Begin(string? savedServer)
    {
        if (StartupRoute.Initial(savedServer, signedIn: true) == StartupPhase.Checking) return ConnectAsync(savedServer!);   // the account gate has run before Begin
        ShowServerSetup(); return Task.CompletedTask;
    }
}
