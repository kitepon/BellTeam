using Avalonia;
using Avalonia.Controls;
using Avalonia.Input.Platform;
using Avalonia.Layout;
using Avalonia.Threading;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

internal sealed record DeviceRoleOperations(
    Func<Task<string?>> Read,   // null = this device is in no entry (not registered)
    Func<string, Task<string>>? Recover,   // null on a PC: only a store-capable child (iPhone, iPad, Mac, Android) can be promoted (contract 1.70 11.13 rule 3)
    Func<string, Func<string?, Task<bool>>, Task<string?>>? Approve,   // null on a PC: approving another device is a parent act, and a PC is never a parent
    Func<string, Action<HandOverView>, CancellationToken, Task<string>>? HandOver = null,   // contract 1.75 11.12: a child asks the working old parent to hand the parent role over (makeRequest(provider, handOver: true)); null on a PC; returns the role after the old parent answered
    Func<Task<int>>? SignOutOthers = null,
    Func<Task<string?>>? Start = null,   // contract 1.76 11.12: the person's own parent start on an unregistered device that holds the store purchase (keys/start runs from no read path); null on a PC
    Func<string, Action<HandOverView>, CancellationToken, Task<string>>? Join = null);   // the same device registers as a child of the working parent (makeRequest(provider, handOver: false))   // contract 1.75 11: a parent removes every other keyhole of its entry (keys/others) and learns how many; null on a PC (never a parent)

// What the old parent reads: the request's QR, its join code (on demand), and where a pasted return link goes (the LAN did not take the answer).
internal sealed record HandOverView(string Qr, Func<CancellationToken, Task<string>>? BoundCode, Func<string, Task<string?>> Take);   // BoundCode: the lbc1 join code, made only when the person asks for it (it signs in; never before the QR shows)

internal sealed class DeviceRoleCard(Func<DeviceRoleOperations?> open, Func<Exception, string> describe, CancellationToken token) : StackPanel
{
    internal static string Unexpected => LinuxStrings.DeviceRoleCard_Unexpected_1;
    private DeviceRoleOperations? operations;
    private string? role, error, returnLink;
    private string code = "";
    private bool busy, confirmRecovery, choosingHandOver, choosingJoin, confirmStart, unregistered;
    private HandOverView? handOverView;
    private int? signedOut;
    private DateTimeOffset handOverExpiry;
    private CancellationTokenSource? handOverAttempt;
    private TaskCompletionSource<bool>? confirmAddition;

    protected override void OnLoaded(Avalonia.Interactivity.RoutedEventArgs e)
    {
        base.OnLoaded(e);
        RoleChanged += Reload; ApprovalStarted += ClearResult;
        _ = LoadAsync();
        if (follow is null) { follow = new() { Interval = TimeSpan.FromSeconds(5) }; follow.Tick += (_, _) => _ = FollowRoleAsync(); }
        follow.Start();
    }

    protected override void OnUnloaded(Avalonia.Interactivity.RoutedEventArgs e) { follow?.Stop(); stateVersion++; RoleChanged -= Reload; ApprovalStarted -= ClearResult; base.OnUnloaded(e); }

    // F8: a new parent reached through a return link changes this device's role with nothing done here (Apple followRole()). Ask while showing a parent.
    private DispatcherTimer? follow;
    private bool following;
    private int stateVersion;   // an action or a close: an older poll answer is dropped

    internal async Task FollowRoleAsync()
    {
        if (token.IsCancellationRequested) { follow?.Stop(); return; }
        if (following || busy || role != "parent" || operations is not { } held) return;
        following = true;
        var asked = stateVersion;
        try
        {
            var next = await held.Read();
            if (asked != stateVersion || busy || token.IsCancellationRequested || next == role) return;
            role = shownRole = next;
            unregistered = next is null;
            signedOut = null; returnLink = null;   // both belong to the parent this device no longer is
            Render();
            RoleShown?.Invoke();
        }
        catch (Exception) { }   // offline or the like: keep the shown role, the next tick asks again
        finally { following = false; }
    }

    // The old parent's other approval path (the QR scan, ApprovePanel) changed this device's role on the server: read it again at once.
    internal static event Action? RoleChanged;
    internal static void NoteRoleChanged() => RoleChanged?.Invoke();
    private void Reload() => Dispatcher.UIThread.Post(() => _ = LoadAsync());
    // The last sign-out-others line belongs to that action: the next approval, on either path, starts clean.
    internal static event Action? ApprovalStarted;
    internal static void NoteApprovalStarted() => ApprovalStarted?.Invoke();
    private void ClearResult() => Dispatcher.UIThread.Post(() => { if (signedOut is null) return; signedOut = null; Render(); });

    // The account card follows this: approving another device is a parent act (F8).
    internal string? Role => role;
    internal event Action? RoleShown;
    private string? shownRole;

    // One read of this device's entry (keys/me). 401 not_signed_in is "in no entry": only an explicit parent start that is still waiting for a server may start one here, otherwise the lost registration is dropped and the answer is null.
    // held: the registration this device keeps (null = none, or one still on its way to the server). It is lost only if the same one was held before the read began: the reply to a join can arrive while the read runs. Pass the whole reply, not its Until (null on a Google one).
    // notSignedIn: the two apps carry LoginBillingException in different packages, so each names its own.
    internal static async Task<string?> ReadEntryAsync(Func<Task<string>> me, Func<Exception, bool> notSignedIn, Func<Task<bool>> startWaiting, Func<Task> start, Func<Task> lost, Action entered, Func<object?> held)
    {
        var before = held();
        try { var found = await me(); entered(); return found; }
        catch (Exception error) when (notSignedIn(error))
        {
            if (!await startWaiting()) { if (before is not null && Equals(before, held())) await lost(); return null; }
            await start(); return await me();
        }
    }

    private bool reread;   // a change noted while a read or an action was running: read again after it, never drop it

    internal Task LoadAsync()
    {
        if (busy) { reread = true; return Task.CompletedTask; }
        return RunAsync(async () =>
        {
            unregistered = false;
            operations = open();
            role = operations is null ? null : await operations.Read();
            unregistered = operations is not null && role is null;
        });
    }

    private Task RecoverAsync(string provider)
    {
        confirmRecovery = false;
        return RunAsync(async () => role = await operations!.Recover!(provider));
    }

    private Task StartAsync()
    {
        confirmStart = false;
        return RunAsync(async () => { role = await operations!.Start!(); unregistered = role is null; });
    }

    private Task AskParentAsync(Func<string, Action<HandOverView>, CancellationToken, Task<string>> ask, string provider)
    {
        choosingHandOver = choosingJoin = false;
        handOverAttempt = CancellationTokenSource.CreateLinkedTokenSource(token);
        return RunAsync(async () =>
        {
            try { role = await ask(provider, view => Dispatcher.UIThread.Post(() => { handOverView = view; handOverExpiry = DateTimeOffset.Now.AddMinutes(LocalForm.ListenMinutes); Render(); }), handOverAttempt.Token); unregistered = false; }
            finally { handOverView = null; handOverAttempt.Dispose(); handOverAttempt = null; }
        });
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (busy || token.IsCancellationRequested) return;
        busy = true;
        stateVersion++;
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
        if (reread && !token.IsCancellationRequested) { reread = false; await LoadAsync(); }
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
        var choices = unregistered && operations?.Start is not null;
        if (role is not null || choices)
            Children.Add(Text(role switch { "parent" => LinuxStrings.DeviceRoleCard_HeadingParent, "child" => LinuxStrings.DeviceRoleCard_HeadingChild, _ => LinuxStrings.DeviceRoleCard_Render_1 }, 16, Ink));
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
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_6, () => AskParentAsync(operations!.HandOver!, "apple")));
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_7, () => AskParentAsync(operations!.HandOver!, "google")));
            Children.Add(ActionButton(LinuxStrings.ApprovalsDetail_Answering_5, () => { choosingHandOver = false; Render(); return Task.CompletedTask; }));
        }
        else if (choosingJoin)
        {
            Children.Add(Text(LocalFormText.FirstSignIn, 14, Ink));
            Children.Add(ActionButton(SignInText.Apple, () => AskParentAsync(operations!.Join!, "apple")));
            Children.Add(ActionButton(SignInText.Google, () => AskParentAsync(operations!.Join!, "google")));
            Children.Add(ActionButton(LinuxStrings.ApprovalsDetail_Answering_5, () => { choosingJoin = false; Render(); return Task.CompletedTask; }));
        }
        else if (confirmStart)
        {
            Children.Add(Text(LinuxStrings.DeviceRoleCard_StartLead, 14, Ink));
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_StartParent, StartAsync));
            Children.Add(ActionButton(LinuxStrings.ApprovalsDetail_Answering_5, () => { confirmStart = false; Render(); return Task.CompletedTask; }));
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
        else if (!busy && choices)
        {
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_StartParent, () => { confirmStart = true; Render(); return Task.CompletedTask; }));
            if (operations!.Join is not null) Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_JoinAsChild, () => { choosingJoin = true; Render(); return Task.CompletedTask; }));
            if (operations.HandOver is not null) Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_HandOverStart, () => { choosingHandOver = true; Render(); return Task.CompletedTask; }));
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
                    signedOut = null;
                    returnLink = await approve(request, ConfirmAdditionAsync);
                    if (returnLink is not null) code = "";
                })));
            }
            if (operations.SignOutOthers is { } signOut)
            {
                Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_SignOutOthers, () => RunAsync(async () => { signedOut = null; signedOut = await signOut(); })));
                if (signedOut is { } removed) Children.Add(Text(string.Format(removed == 1 ? LinuxStrings.DeviceRoleCard_SignedOutOne : LinuxStrings.DeviceRoleCard_SignedOutOthers, removed), 14, Muted));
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
