using Avalonia;
using Avalonia.Controls;
using Avalonia.Input.Platform;
using Avalonia.Layout;
using Avalonia.Threading;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

internal sealed record DeviceRoleOperations(
    Func<Task<string>> Read,
    Func<string, Task<string>>? Recover,   // null on a PC: only a store-capable child (iPhone, iPad, Mac, Android) can be promoted (contract 1.70 11.13 rule 3)
    Func<string, Func<string?, Task<bool>>, Task<string?>>? Approve,   // null on a PC: approving another device is a parent act, and a PC is never a parent
    Func<string, Action<HandOverView>, CancellationToken, Task<string>>? HandOver = null,   // contract 1.75 11.12: a child asks the working old parent to hand the parent role over (makeRequest(provider, handOver: true)); null on a PC; returns the role after the old parent answered
    Func<Task<int>>? SignOutOthers = null);   // contract 1.75 11: a parent removes every other keyhole of its entry (keys/others) and learns how many; null on a PC (never a parent)

// What the old parent reads: the request's QR, its join code (on demand), and where a pasted return link goes (the LAN did not take the answer).
internal sealed record HandOverView(string Qr, Func<CancellationToken, Task<string>>? BoundCode, Func<string, Task<string?>> Take);   // BoundCode: the lbc1 join code, made only when the person asks for it (it signs in; never before the QR shows)

internal sealed class DeviceRoleCard(Func<DeviceRoleOperations?> open, Func<Exception, string> describe, CancellationToken token) : StackPanel
{
    internal static string Unexpected => LinuxStrings.DeviceRoleCard_Unexpected_1;
    private DeviceRoleOperations? operations;
    private string? role, error, returnLink;
    private string code = "";
    private bool busy, confirmRecovery, choosingHandOver;
    private HandOverView? handOverView;
    private int? signedOut;
    private DateTimeOffset handOverExpiry;
    private CancellationTokenSource? handOverAttempt;
    private TaskCompletionSource<bool>? confirmAddition;

    protected override void OnLoaded(Avalonia.Interactivity.RoutedEventArgs e)
    {
        base.OnLoaded(e);
        RoleChanged += Reload;
        _ = LoadAsync();
    }

    protected override void OnUnloaded(Avalonia.Interactivity.RoutedEventArgs e) { RoleChanged -= Reload; base.OnUnloaded(e); }

    // The old parent's other approval path (the QR scan, ApprovePanel) changed this device's role on the server: read it again at once.
    internal static event Action? RoleChanged;
    internal static void NoteRoleChanged() => RoleChanged?.Invoke();
    private void Reload() => Dispatcher.UIThread.Post(() => _ = LoadAsync());

    // The account card follows this: approving another device is a parent act (F8).
    internal string? Role => role;
    internal event Action? RoleShown;
    private string? shownRole;

    internal Task LoadAsync() => RunAsync(async () =>
    {
        operations = open();
        role = operations is null ? null : await operations.Read();
    });

    private Task RecoverAsync(string provider)
    {
        confirmRecovery = false;
        return RunAsync(async () => role = await operations!.Recover!(provider));
    }

    private Task HandOverAsync(string provider)
    {
        choosingHandOver = false;
        handOverAttempt = CancellationTokenSource.CreateLinkedTokenSource(token);
        return RunAsync(async () =>
        {
            try { role = await operations!.HandOver!(provider, view => Dispatcher.UIThread.Post(() => { handOverView = view; handOverExpiry = DateTimeOffset.Now.AddMinutes(LocalForm.ListenMinutes); Render(); }), handOverAttempt.Token); }
            finally { handOverView = null; handOverAttempt.Dispose(); handOverAttempt = null; }
        });
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (busy || token.IsCancellationRequested) return;
        busy = true;
        error = null;
        Render();
        try { await action(); }
        catch (OperationCanceledException) { }   // the screen closed, or the person pressed やめる
        catch (Exception failure) { error = describe(failure); }
        finally
        {
            busy = false;
            if (!token.IsCancellationRequested) Render();
            if (role != shownRole) { shownRole = role; RoleShown?.Invoke(); }
        }
    }

    private string? askedRole;

    private Task<bool> ConfirmAdditionAsync(string? requestedRole) => Dispatcher.UIThread.InvokeAsync(async () =>
    {
        if (requestedRole is not ("child" or "parent") || token.IsCancellationRequested) return false;   // 1.75: a request for the parent role (a hand-over from this working parent) is answered like a child's
        var answer = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        confirmAddition = answer; askedRole = requestedRole;
        Render();
        using var cancelled = token.Register(() => answer.TrySetResult(false));
        try { return await answer.Task; }
        finally { confirmAddition = null; }
    });

    private void Render()
    {
        Children.Clear();
        Spacing = 8;
        if (role is not null)
            Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_1, 16, Ink));
        if (confirmAddition is { } answer)
        {
            Children.Add(Text(askedRole == "parent" ? LinuxStrings.DeviceRoleCard_ConfirmParent : LinuxStrings.DeviceRoleCard_Render_2, 14, Ink));
            if (askedRole == "parent") Children.Add(Text(LinuxStrings.DeviceRoleCard_StepDown, 14, Ink, Avalonia.Media.FontWeight.SemiBold));
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_3, () => { answer.TrySetResult(true); return Task.CompletedTask; }));
            Children.Add(ActionButton(LinuxStrings.ApprovalsDetail_Answering_5, () => { answer.TrySetResult(false); return Task.CompletedTask; }));
        }
        else if (confirmRecovery)
        {
            Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_5, 14, Ink));
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_6, () => RecoverAsync("apple")));
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_7, () => RecoverAsync("google")));
            Children.Add(ActionButton(LinuxStrings.ApprovalsDetail_Answering_5, () => { confirmRecovery = false; Render(); return Task.CompletedTask; }));
        }
        else if (choosingHandOver)
        {
            Children.Add(Text(LinuxStrings.DeviceRoleCard_HandOverLead, 14, Ink));
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_6, () => HandOverAsync("apple")));
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_7, () => HandOverAsync("google")));
            Children.Add(ActionButton(LinuxStrings.ApprovalsDetail_Answering_5, () => { choosingHandOver = false; Render(); return Task.CompletedTask; }));
        }
        else if (handOverView is { } view)
        {
            Children.Add(Text(LinuxStrings.DeviceRoleCard_HandOverWaiting, 14, Ink));
            var qr = new QrView(view.Qr, 220) { HorizontalAlignment = HorizontalAlignment.Left };
            Avalonia.Automation.AutomationProperties.SetName(qr, LinuxStrings.DeviceRoleCard_Render_10);
            Children.Add(qr);
            Children.Add(Text(LocalFormText.ValidUntil(handOverExpiry), 13, Muted));   // the same 10-minute line as the sign-in QR
            if (view.BoundCode is { } bound) Children.Add(ApprovalsWindow.BoundJoinCode(bound, ""));
            Children.Add(ReturnLinkBox.Create(view.Take));
            Children.Add(ActionButton(LinuxStrings.ApprovalsDetail_Answering_5, () => { handOverAttempt?.Cancel(); return Task.CompletedTask; }));
        }
        else if (returnLink is { } link)
        {
            Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_9, 14, Ink));
            var qr = new QrView(link, 150) { HorizontalAlignment = HorizontalAlignment.Left };
            Avalonia.Automation.AutomationProperties.SetName(qr, LinuxStrings.DeviceRoleCard_Render_10);
            Children.Add(qr);
            if (JoinCodeView.Create(link, "") is { } text) Children.Add(text);   // 11.12: the QR's own text beside it, selectable, with copy
            Children.Add(ActionButton(LinuxStrings.ApprovalsViews_NotUsable_1, () => { returnLink = null; return LoadAsync(); }));   // closing the answer shows the role the server holds now (the old parent became a child)
        }
        else if (!busy && role == "child" && operations?.Recover is not null)
        {
            if (operations.HandOver is not null) Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_HandOverStart, () => { choosingHandOver = true; Render(); return Task.CompletedTask; }));   // the old parent still works
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_12, () => { confirmRecovery = true; Render(); return Task.CompletedTask; }));   // the old parent is lost or unusable
        }
        else if (!busy && role == "parent" && (operations?.Approve is not null || operations?.SignOutOthers is not null))
        {
            if (operations.Approve is { } approve)
            {
                Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_13, 14, Ink));
                var input = new TextBox { PlaceholderText = LinuxStrings.DeviceRoleCard_Render_14, Text = code };
                Avalonia.Automation.AutomationProperties.SetName(input, LinuxStrings.DeviceRoleCard_Render_14); Avalonia.Input.TextInput.TextInputOptions.SetContentType(input, Avalonia.Input.TextInput.TextInputContentType.Url); Avalonia.Input.TextInput.TextInputOptions.SetAutoCapitalization(input, false);
                input.TextChanged += (_, _) => code = input.Text ?? "";
                Children.Add(input);
                Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_16, () => RunAsync(async () =>
                {
                    var request = code.Trim();
                    if (request.Length == 0) return;
                    returnLink = await approve(request, ConfirmAdditionAsync);
                    if (returnLink is not null) code = "";
                })));
            }
            if (operations.SignOutOthers is { } signOut)
            {
                Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_SignOutOthers, () => RunAsync(async () => { signedOut = null; signedOut = await signOut(); })));
                if (signedOut is { } removed) Children.Add(Text(string.Format(LinuxStrings.DeviceRoleCard_SignedOutOthers, removed), 14, Muted));
            }
        }
        if (busy && handOverView is null && confirmAddition is null) Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_17, 14, Muted));   // a wait for the person's own scan or tap is not a check
        if (error is not null) Children.Add(Banner(error));
        if (Children.Count == 1 && role is not null) Children.Clear();   // a PC child or parent has no action: the heading alone would be an empty card
    }

    private Button ActionButton(string title, Func<Task> action)
    {
        var button = Capsule(title, Fill, Ink, 8, 13, new Thickness(14, 8));   // the same capsule as the other settings cards (a bare Button is the grey default)
        button.FontWeight = Avalonia.Media.FontWeight.Normal; button.HorizontalAlignment = HorizontalAlignment.Left;
        button.Click += async (_, _) =>
        {
            if (token.IsCancellationRequested) return;
            try { await action(); }
            catch (Exception failure) { error = describe(failure); Render(); }
        };
        return button;
    }
}
