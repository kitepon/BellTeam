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
    Func<string, Task<string>> Recover,
    Func<string, Func<string?, Task<bool>>, Task<string?>> Approve);

internal sealed class DeviceRoleCard(Func<DeviceRoleOperations?> open, Func<Exception, string> describe, CancellationToken token) : StackPanel
{
    internal const string Unexpected = "端末の役割を確認できませんでした。";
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
        return RunAsync(async () => role = await operations!.Recover(provider));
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
            Children.Add(Text("この端末の役割", 16, Ink));
        if (confirmAddition is { } answer)
        {
            Children.Add(Text("参加コードを出した端末を子として登録します。", 14, Ink));
            Children.Add(ActionButton("承認", () => { answer.TrySetResult(true); return Task.CompletedTask; }));
            Children.Add(ActionButton("やめる", () => { answer.TrySetResult(false); return Task.CompletedTask; }));
        }
        else if (confirmRecovery)
        {
            Children.Add(Text("これまでの親端末の登録が外れます。この端末が親になり、ほかの子端末は残ります。", 14, Ink));
            Children.Add(ActionButton("Appleで引き継ぐ", () => RecoverAsync("apple")));
            Children.Add(ActionButton("Googleで引き継ぐ", () => RecoverAsync("google")));
            Children.Add(ActionButton("やめる", () => { confirmRecovery = false; Render(); return Task.CompletedTask; }));
        }
        else if (returnLink is { } link)
        {
            Children.Add(Text("参加コードを出した端末で、この返事を開いてください。", 14, Ink));
            var qr = new QrView(link, 150) { HorizontalAlignment = HorizontalAlignment.Left };
            Avalonia.Automation.AutomationProperties.SetName(qr, "端末承認の返事の QR");
            Children.Add(qr);
            Children.Add(ActionButton(LocalFormText.ReturnCopy, async () =>
            {
                if (TopLevel.GetTopLevel(this)?.Clipboard is { } clipboard)
                    await clipboard.SetTextAsync(link);
            }));
            Children.Add(ActionButton("閉じる", () => { returnLink = null; Render(); return Task.CompletedTask; }));
        }
        else if (!busy && role == "child")
            Children.Add(ActionButton("使えない親端末から引き継ぐ", () => { confirmRecovery = true; Render(); return Task.CompletedTask; }));
        else if (!busy && role == "parent")
        {
            Children.Add(Text("この端末は親端末です。", 14, Ink));
            var input = new TextBox { PlaceholderText = "別の端末の参加コード", Text = code };
            Avalonia.Automation.AutomationProperties.SetName(input, "別の端末の参加コード");
            input.TextChanged += (_, _) => code = input.Text ?? "";
            Children.Add(input);
            Children.Add(ActionButton("別の端末を承認する", () => RunAsync(async () =>
            {
                var request = code.Trim();
                if (request.Length == 0) return;
                returnLink = await operations!.Approve(request, ConfirmAdditionAsync);
                if (returnLink is not null) code = "";
            })));
        }
        if (busy) Children.Add(Text("確認しています…", 14, Muted));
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
