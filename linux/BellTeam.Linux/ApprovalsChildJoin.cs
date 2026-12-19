using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using Kitepon.ApprovalBox.Client;
using static BellTeam.Linux.LatticeLook;

namespace BellTeam.Linux;

// This device joins the Owner's Approval Box as a CHILD (child-join.md; Owner 2026-11-24): the one screen, the same on every client. Not joined, it is the first thing the 決裁箱 window shows (the first-screen approval view is the model):
// the sign-in (the same words and buttons as the first screen) and, after it, the QR his iPhone reads. Once joined the window is the normal 決裁箱 and its connection block carries 「決裁箱につながっています」 with 「つなぎを外す」.
// A child is never a parent: no 「ほかの端末を追加する」, no purchase, no plan.
internal sealed partial class ApprovalsWindow
{
    private bool leaving;   // 「つなぎを外す」 asked once: 外す / やめる
    private string? lastProvider;   // the button last pressed: 「もう一度つなぐ」 asks the same sign-in again (requestJoin always takes a provider)

    private void Request(string provider) { lastProvider = provider; Device?.RequestJoin(provider); }

    private ChildJoinState? Join => Device?.Join;

    private Control JoinScreen(ChildJoinState join)
    {
        var column = new StackPanel { Spacing = 10 };
        if (join.Phase == JoinPhase.Waiting && join.QrLink is { Length: > 0 } link)
            AddWaiting(column, join, link, () => Device?.CancelJoin(), Device?.BoundCode);
        else
        {
            column.Children.Add(new Border { Child = Icon(Globe, 26, Violet), HorizontalAlignment = HorizontalAlignment.Center });
            column.Children.Add(Text(ChildJoinText.Title, 18, Ink, FontWeight.Bold));
            column.Children.Add(Text(ChildJoinText.Lead, 14.5, Ink, wrap: true));
            if (join.Removed) column.Children.Add(Text(ChildJoinText.Removed, 14, Ink, FontWeight.SemiBold, wrap: true));
            if (join.Phase == JoinPhase.Failed) column.Children.Add(Text(ChildJoinText.FailedLine(join.Code, join.Words), 14, Red, FontWeight.SemiBold, wrap: true));
            if (join.Phase == JoinPhase.SigningIn)
            {
                column.Children.Add(Text(SignInText.Waiting, 14, Muted, wrap: true));
                column.Children.Add(Wide(Action(SignInText.Cancel, null), () => Device?.CancelJoin()));
            }
            else if (join.Phase == JoinPhase.Failed && lastProvider is { } again) column.Children.Add(Wide(Action(ChildJoinText.ConnectAgain, null, true), () => Request(again)));
            else
            {
                column.Children.Add(Text(LocalFormText.FirstSignInChildOnly, 13, Muted, wrap: true));
                // Apple's rule: its button is black and the first, and the only black one.
                var apple = Wide(Action(SignInText.Apple, null, true), () => Request("apple")); apple.Background = Brushes.Black; apple.Foreground = Brushes.White;
                column.Children.Add(apple); column.Children.Add(Wide(Action(SignInText.Google, null), () => Request("google")));
            }
        }
        var card = Glass(column, 22, new Thickness(26, 24)); card.MaxWidth = 520; card.HorizontalAlignment = HorizontalAlignment.Center; card.VerticalAlignment = VerticalAlignment.Center;
        return card;
    }

    // The waiting screen: the QR, how long it holds, and the code. On a phone the parent is usually this same phone, so the first action opens the code in 決裁箱 and the hint covers both cases; a PC keeps the QR sentence.
    internal static void AddWaiting(StackPanel column, ChildJoinState join, string link, System.Action cancel, Func<CancellationToken, Task<string>>? boundCode = null)
    {
        var phone = JoinCodeView.OpenOnThisPhone is not null;
        column.Children.Add(Text(ChildJoinText.WaitingTitle, 18, Ink, FontWeight.Bold));
        var code = new QrView(link, 280) { HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 6, 0, 0) }; Avalonia.Automation.AutomationProperties.SetName(code, ChildJoinText.QrLabel);
        column.Children.Add(code);
        var valid = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Spacing = 8 };
        valid.Children.Add(Spinner(14)); if (join.ExpiresAt is { } until) valid.Children.Add(Text(LocalFormText.ValidUntil(until), 13, Muted));
        column.Children.Add(valid);
        var hint = phone ? ChildJoinText.CodeHintPhone : ChildJoinText.CodeHint;
        if (JoinCodeView.Create(join.JoinCode, hint, ChildJoinText.CodeOpen) is { } joinCode) column.Children.Add(joinCode);
        else
        {
            if (!phone) column.Children.Add(Text(LocalFormText.Qr, 14, Ink, wrap: true));
            if (boundCode is not null) column.Children.Add(BoundJoinCode(boundCode, hint));
        }
        column.Children.Add(Wide(Action(ChildJoinText.LeaveNo, null), cancel));
    }

    // waitingText: this platform's code needs a second sign-in elsewhere (Linux: a browser tab, SEC-116); say so beside the button, with やめる to stop the wait. failure: one line for an exception, null for a quiet cancel. Both null = the shared (Android, 決裁箱) behaviour.
    internal static Control BoundJoinCode(Func<CancellationToken, Task<string>> boundCode, string hint, string? waitingText = null, Func<Exception, string?>? failure = null)
    {
        var panel = new StackPanel { Spacing = 6 };
        var show = Action(ChildJoinText.CodeLabel, null);
        var error = Text(ChildJoinText.FailedLine(null), 13, Red, wrap: true);
        error.IsVisible = false;
        CancellationTokenSource? current = null;
        var waiting = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, IsVisible = false };
        if (waitingText is not null)
        {
            waiting.Children.Add(Spinner(14)); waiting.Children.Add(Text(waitingText, 13, Muted));
            var stop = Action(SignInText.Cancel, null); stop.Click += (_, _) => current?.Cancel(); waiting.Children.Add(stop);
        }
        panel.Children.Add(show);
        panel.Children.Add(waiting);
        panel.Children.Add(error);
        show.Click += async (_, _) =>
        {
            using var request = new CancellationTokenSource();
            current = request;
            void Detached(object? sender, VisualTreeAttachmentEventArgs args) => request.Cancel();
            panel.DetachedFromVisualTree += Detached;
            show.IsEnabled = false;
            waiting.IsVisible = waitingText is not null;
            error.IsVisible = false;
            try
            {
                var code = await boundCode(request.Token);
                if (!request.IsCancellationRequested && JoinCodeView.Create(code, hint, ChildJoinText.CodeOpen) is { } view)
                {
                    panel.Children.Clear();
                    panel.Children.Add(view);
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception ex) when (ex is ChildJoinException or InvalidOperationException || failure is not null)
            {
                var line = failure is null ? error.Text : failure(ex);
                error.Text = line; error.IsVisible = !request.IsCancellationRequested && !string.IsNullOrEmpty(line);
            }
            finally
            {
                panel.DetachedFromVisualTree -= Detached;
                current = null;
                show.IsEnabled = true;
                waiting.IsVisible = false;
            }
        };
        return panel;
    }

    private static Button Wide(Button button, System.Action click) { button.HorizontalAlignment = HorizontalAlignment.Stretch; button.HorizontalContentAlignment = HorizontalAlignment.Center; button.Click += (_, _) => click(); return button; }

    // The block line of a joined device, above 「AIの許可待ちを決裁箱へ送る」: the state and the one action (two steps: 外す / やめる; the host's own BellTeam login is untouched).
    internal Control? JoinedBlock()
    {
        if (Join is not { Phase: JoinPhase.Joined }) return null;
        var block = new StackPanel { Spacing = 10, Margin = new Thickness(0, 18, 0, 0) };
        block.Children.Add(new Border { Height = 1, Background = Brush(Muted, 0x44) });
        block.Children.Add(Text(ChildJoinText.Joined, 14.5, Ink, FontWeight.SemiBold, wrap: true));
        var row = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Spacing = 8 };
        if (!leaving) { var leave = Action(ChildJoinText.Leave, null); leave.Click += (_, _) => { leaving = true; Render(); }; row.Children.Add(leave); }
        else
        {
            var yes = Action(ChildJoinText.LeaveYes, null, true); yes.Click += async (_, _) => { leaving = false; if (Device is { } device) await device.LeaveAsync(); if (!life.IsCancellationRequested) Render(); };
            var no = Action(ChildJoinText.LeaveNo, null); no.Click += (_, _) => { leaving = false; Render(); };
            row.Children.Add(yes); row.Children.Add(no);
        }
        block.Children.Add(row);
        return block;
    }
}
