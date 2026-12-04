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
    Func<string, Func<string?, Task<bool>>, Task<string?>>? Approve);   // null on a PC: approving another device is a parent act, and a PC is never a parent

internal sealed class DeviceRoleCard(Func<DeviceRoleOperations?> open, Func<Exception, string> describe, CancellationToken token) : StackPanel
{
    internal static string Unexpected => LinuxStrings.DeviceRoleCard_Unexpected_1;
    private DeviceRoleOperations? operations;
    private string? role, error, returnLink;
    private string code = "";
    private bool busy, confirmRecovery;
    private TaskCompletionSource<bool>? confirmAddition;

    protected override void OnLoaded(Avalonia.Interactivity.RoutedEventArgs e)
    {
        base.OnLoaded(e);
        _ = LoadAsync();
    }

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

    private async Task RunAsync(Func<Task> action)
    {
        if (busy || token.IsCancellationRequested) return;
        busy = true;
        error = null;
        Render();
        try { await action(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception failure) { error = describe(failure); }
        finally
        {
            busy = false;
            if (!token.IsCancellationRequested) Render();
        }
    }

    private Task<bool> ConfirmAdditionAsync(string? requestedRole) => Dispatcher.UIThread.InvokeAsync(async () =>
    {
        if (requestedRole != "child" || token.IsCancellationRequested) return false;
        var answer = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        confirmAddition = answer;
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
            Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_2, 14, Ink));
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
        else if (returnLink is { } link)
        {
            Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_9, 14, Ink));
            var qr = new QrView(link, 150) { HorizontalAlignment = HorizontalAlignment.Left };
            Avalonia.Automation.AutomationProperties.SetName(qr, LinuxStrings.DeviceRoleCard_Render_10);
            Children.Add(qr);
            if (JoinCodeView.Create(link, "") is { } text) Children.Add(text);   // 11.12: the QR's own text beside it, selectable, with copy
            Children.Add(ActionButton(LinuxStrings.ApprovalsViews_NotUsable_1, () => { returnLink = null; Render(); return Task.CompletedTask; }));
        }
        else if (!busy && role == "child" && operations?.Recover is not null)
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_12, () => { confirmRecovery = true; Render(); return Task.CompletedTask; }));
        else if (!busy && role == "parent" && operations?.Approve is not null)
        {
            Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_13, 14, Ink));
            var input = new TextBox { PlaceholderText = LinuxStrings.DeviceRoleCard_Render_14, Text = code };
            Avalonia.Automation.AutomationProperties.SetName(input, LinuxStrings.DeviceRoleCard_Render_14);
            input.TextChanged += (_, _) => code = input.Text ?? "";
            Children.Add(input);
            Children.Add(ActionButton(LinuxStrings.DeviceRoleCard_Render_16, () => RunAsync(async () =>
            {
                var request = code.Trim();
                if (request.Length == 0) return;
                returnLink = await operations.Approve(request, ConfirmAdditionAsync);
                if (returnLink is not null) code = "";
            })));
        }
        if (busy) Children.Add(Text(LinuxStrings.DeviceRoleCard_Render_17, 14, Muted));
        if (error is not null) Children.Add(Banner(error));
    }

    private Button ActionButton(string title, Func<Task> action)
    {
        var button = new Button { Content = title, HorizontalAlignment = HorizontalAlignment.Left };
        button.Click += async (_, _) =>
        {
            if (token.IsCancellationRequested) return;
            try { await action(); }
            catch (Exception failure) { error = describe(failure); Render(); }
        };
        return button;
    }
}
