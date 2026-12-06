using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

// Page bodies of the Mac settings. Each loader catches its own failures and shows them with the reason; nothing is retried.
public sealed partial class SettingsWindow
{
    private const string PrivacyPolicyUrl = "https://kitepon.dev/privacy/";
    private const string SupportUrl = "https://kitepon.dev/support/";

    private static StackPanel CardTitle(string glyph, string title, double size = 13)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal };
        line.Children.Add(Glyph(glyph, size, Ink)); line.Children.Add(Text(title, size, Ink, FontWeights.SemiBold, new Thickness(8, 0, 0, 0)));
        return line;
    }
    private static Border FillRow(UIElement content, Action? click)
    {
        var row = new Border { Child = content, Background = Fill, CornerRadius = new CornerRadius(8), Padding = new Thickness(12, 10, 12, 10), Margin = new Thickness(0, 8, 0, 0), Cursor = click is null ? null : System.Windows.Input.Cursors.Hand };
        if (click is not null) row.MouseLeftButtonUp += (_, _) => click();
        return row;
    }
    private static Button OpenLink(string label, string url, Action<string> failed)
    {
        var button = Capsule(label, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 8, 0, 0); button.FontWeight = FontWeights.Normal;
        button.Click += (_, _) => { try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch (Exception error) { failed(AppStrings.OnePasswordView_LinkButton_1(error.Message)); } };
        return button;
    }
    private static TextBlock Loading(string text) => Text(text, 13, Secondary, null, new Thickness(0, 10, 0, 0));

    // ---- プロフィール ----
    // Saves the Owner only; the team rules are their own item (settings-user-flow B13).
    private async Task ProfilePageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Profile);
        var content = new StackPanel(); page.Children.Add(content); content.Children.Add(Loading(AppStrings.FeatureEditor_InitializeAsync_1));
        try
        {
            var api = workspace.Planning;
            var original = (await api.OwnerAsync(token)).Owner; token.ThrowIfCancellationRequested();
            UpdateProfileRow(original); content.Children.Clear();
            var avatar = new AvatarPicker(original.Avatar, name: original.Name, quiet: true) { HorizontalAlignment = HorizontalAlignment.Center }; InitialLoads.Add(avatar.LoadAsync());
            var name = Field(AppStrings.MemberEditors_Build_1, original.Name); var profile = Field(AppStrings.MemberEditors_Build_18, original.Profile, multiline: true);
            content.Children.Add(FormSection(AppStrings.SettingsEditors_profileName_1, new GroupCard(Row(avatar, 0), Row(name.Element), Row(profile.Element))));
            var x = Field(AppStrings.SettingsPages_ProfilePageAsync_5, original.XUrl); var github = Field(AppStrings.SettingsPages_ProfilePageAsync_6, original.GithubUrl);
            var group = new GroupCard(Row(x.Element), Row(github.Element));
            var links = new List<(TextBox Label, TextBox Url)>();
            group.Add(Row(IconButtonRow("\uE710", AppStrings.SettingsPages_ProfilePageAsync_7, Violet, () => AddLink(new("", "")))));
            void AddLink(OwnerLink value)
            {
                var label = Field(AppStrings.MemberEditors_Build_1, value.Label); var url = Field("URL", value.Url);
                var fields = new StackPanel(); fields.Children.Add(label.Element); fields.Children.Add(new Border { Height = 1, Background = Hairline, Margin = new Thickness(0, 8, 0, 8) }); fields.Children.Add(url.Element);
                var line = new Grid(); line.ColumnDefinitions.Add(new ColumnDefinition()); line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); line.Children.Add(fields);
                var delete = Capsule("\uE74D", Brushes.Transparent, Red, 8, 14, new Thickness(8, 4, 8, 4)); delete.FontFamily = Icons; delete.Margin = new Thickness(8, 0, 0, 0); delete.VerticalAlignment = VerticalAlignment.Center; System.Windows.Automation.AutomationProperties.SetName(delete, AppStrings.SettingsPages_ProfilePageAsync_9);
                Grid.SetColumn(delete, 1); line.Children.Add(delete);
                var holder = Row(line); links.Add((label.Box, url.Box));
                delete.Click += (_, _) => { links.Remove((label.Box, url.Box)); group.Remove(holder); };
                group.Insert(group.Count - 1, holder);
            }
            foreach (var link in original.Links) AddLink(link);
            content.Children.Add(FormSection(AppStrings.SettingsPages_ProfilePageAsync_10, group));
            var save = MainButton(AppStrings.EditorForm_SaveLabel_1); content.Children.Add(save);
            var notice = new StackPanel(); content.Children.Add(notice);
            save.Click += async (_, _) =>
            {
                if (Busy) return;
                notice.Children.Clear();
                if (string.IsNullOrWhiteSpace(name.Box.Text)) { notice.Children.Add(Banner(AppStrings.SettingsPages_ProfilePageAsync_12)); return; }
                Busy = true; save.IsEnabled = false; save.Content = AppStrings.SettingsPages_ProfilePageAsync_13;
                try
                {
                    var edited = original with { Name = name.Box.Text, Profile = profile.Box.Text, Avatar = avatar.Value, XUrl = x.Box.Text, GithubUrl = github.Box.Text, Links = links.Select(link => new OwnerLink(link.Label.Text, link.Url.Text)).ToArray() };
                    var changes = edited.ChangesFrom(original);
                    if (changes.Count != 0) { await api.SaveOwnerAsync(changes, Token); original = edited; UpdateProfileRow(edited); }
                    var saved = Text("", 14, Green, null, new Thickness(0, 10, 0, 0)); saved.Inlines.Add(new System.Windows.Documents.Run("\uE73E ") { FontFamily = Icons }); saved.Inlines.Add(AppStrings.SettingsPages_ProfilePageAsync_14); notice.Children.Add(saved);
                }
                catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
                catch (Exception error) { notice.Children.Add(Banner(AppStrings.SettingsPages_ProfilePageAsync_15(ErrorText(error)))); }
                finally { Busy = false; save.IsEnabled = true; save.Content = AppStrings.EditorForm_SaveLabel_1; }
            };
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { content.Children.Clear(); content.Children.Add(Banner(error.Message)); }
    }

    // ---- チームの決まり ----
    // One card per rule (headline = PURPOSE or the first clause, the id never shown), and 編集する opens the full text (Mac UserRulesView).
    private async Task RulesPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Rules);
        var edit = MainButton(AppStrings.SettingsPages_RulesPageAsync_1); edit.IsEnabled = false; page.Children.Add(edit);
        var prohibition = Capsule(AppStrings.SettingsRatchetRules_Title, Fill, Violet, 10, 14, new Thickness(14, 9, 14, 9));
        prohibition.Margin = new Thickness(0, 12, 0, 0); prohibition.HorizontalAlignment = HorizontalAlignment.Left;
        prohibition.Click += async (_, _) => await OpenRatchetRulesAsync();
        page.Children.Add(prohibition);
        var content = new StackPanel(); page.Children.Add(content); content.Children.Add(Loading(AppStrings.FeatureEditor_InitializeAsync_1));
        try
        {
            var text = (await workspace.Planning.RulesAsync(token)).Text; token.ThrowIfCancellationRequested();
            // The head was drawn before the read; redraw it with the count just read.
            RulesSaved(text);
            content.Children.Clear();
            var document = UserRulesDocument.Parse(text);
            if (document.IsEmpty) content.Children.Add(Text(AppStrings.SettingsPages_RulesPageAsync_3, 14, Secondary, null, new Thickness(0, 14, 0, 0)));
            foreach (var section in document.Sections)
                foreach (var rule in section.Rules)
                {
                    var card = new StackPanel();
                    if (rule.Headline is { } headline) card.Children.Add(Text(headline.Text, 14, Ink, FontWeights.SemiBold));
                    foreach (var clause in rule.Details)
                    {
                        var line = new Grid { Margin = new Thickness(0, 8, 0, 0) }; line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); line.ColumnDefinitions.Add(new ColumnDefinition());
                        var kind = SettingsUi.Badge(clause.Label, clause.Keyword is "NEVER" ? SettingsTone.Orange : clause.Keyword is "FACT" or "WHY" or "PURPOSE" ? SettingsTone.Violet : SettingsTone.Gray); kind.VerticalAlignment = VerticalAlignment.Top; kind.Margin = new Thickness(0, 0, 10, 0);
                        var body = Text(clause.Text, 14, Ink); Grid.SetColumn(body, 1);
                        line.Children.Add(kind); line.Children.Add(body); card.Children.Add(line);
                    }
                    var holder = Card(card); holder.Margin = new Thickness(0, 14, 0, 0); content.Children.Add(holder);
                }
            if (document.PlainLines.Count != 0) { var plain = Card(Text(string.Join("\n", document.PlainLines), 13, Ink)); plain.Margin = new Thickness(0, 14, 0, 0); content.Children.Add(plain); }
            edit.IsEnabled = true; edit.Click += (_, _) => OpenRulesEditor(text);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (rulesText is null) { rulesUnreadable = true; RefreshRows(); }
            content.Children.Clear(); content.Children.Add(Banner(AppStrings.SettingsPages_RulesPageAsync_4(error.Message)));
            var again = Capsule(AppStrings.ApprovalsWindow_Toolbar_15, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); again.HorizontalAlignment = HorizontalAlignment.Left; again.Margin = new Thickness(0, 10, 0, 0); again.FontWeight = FontWeights.Normal;
            again.Click += (_, _) => Reopen(); content.Children.Add(again);
        }
    }

    // The full text, as written; while the PUT is out the text box is locked so nothing typed after pressing is lost (settings-user-flow 5.1).
    private void OpenRulesEditor(string original)
    {
        var form = NewPage(null, scroll: false);
        var head = new Grid(); head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); head.ColumnDefinitions.Add(new ColumnDefinition());
        head.Children.Add(Tile(SettingsPage.Rules, 36));
        var words = new StackPanel { Margin = new Thickness(12, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center }; words.Children.Add(Text(AppStrings.SettingsPages_OpenRulesEditor_1, 16, Ink, FontWeights.SemiBold)); words.Children.Add(Text(AppStrings.SettingsPages_OpenRulesEditor_2, 13, Secondary, null, new Thickness(0, 2, 0, 0)));
        Grid.SetColumn(words, 1); head.Children.Add(words); form.Children.Add(head);
        var box = Field(AppStrings.SettingsPages_OpenRulesEditor_3, original, multiline: true, minHeight: 360);
        form.Children.Add(FormSection(AppStrings.SettingsPages_OpenRulesEditor_3, new GroupCard(Row(box.Element))));
        var save = MainButton(AppStrings.EditorForm_SaveLabel_1); form.Children.Add(save);
        var notice = new StackPanel(); form.Children.Add(notice);
        save.Click += async (_, _) =>
        {
            if (Busy) return;
            notice.Children.Clear(); Busy = true; save.IsEnabled = false; save.Content = AppStrings.SettingsPages_ProfilePageAsync_13; box.Box.IsReadOnly = true;
            try { RulesSaved((await workspace.Planning.SaveRulesAsync(box.Box.Text, Token)).Text); Busy = false; Reopen(); return; }
            catch (OperationCanceledException) when (Token.IsCancellationRequested) { return; }
            catch (Exception error) { notice.Children.Add(Banner(AppStrings.SettingsPages_OpenRulesEditor_7(ErrorText(error)))); }
            Busy = false; save.IsEnabled = true; save.Content = AppStrings.EditorForm_SaveLabel_1; box.Box.IsReadOnly = false;
        };
        ShowSubPage(AppStrings.SettingsPages_OpenRulesEditor_1, new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, Reopen);
    }

    // ---- AIの認証 ----
    // One card of AI rows (Mac AIの認証 list). Each row: name, who runs on it, an optional limit line, the stage badge and a chevron;
    // a filled button only where the Owner has something to do (ログインが必要・失敗・途中, settings-user-flow B18). The row opens the login window.
    private async Task AiPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Ai);
        var list = new StackPanel(); var card = Card(list); card.Margin = new Thickness(0, 6, 0, 0); page.Children.Add(card);
        var fallback = Capsule(FallbackTitle, Fill, Violet, 10, 14, new Thickness(14, 9, 14, 9));
        fallback.Margin = new Thickness(0, 12, 0, 0);
        fallback.HorizontalAlignment = HorizontalAlignment.Left;
        fallback.Click += async (_, _) => await OpenFallbackAsync();
        page.Children.Add(fallback);
        await LoadHarnessesAsync(list, token);
    }

    private async Task LoadHarnessesAsync(StackPanel list, CancellationToken token)
    {
        list.Children.Clear(); list.Children.Add(Loading(AppStrings.SettingsPages_LoadHarnessesAsync_1));
        try
        {
            var api = new HarnessAuthenticationApi(workspace.Management.Api);
            var harnesses = (await api.ListAsync(token)).Harnesses; token.ThrowIfCancellationRequested(); list.Children.Clear();
            var states = new List<Task>();
            foreach (var harness in harnesses)
            {
                if (harness.Id == "claude") { var host = new StackPanel(); list.Children.Add(host); states.Add(LoadClaudeAsync(host, harness, api, token, () => _ = LoadHarnessesAsync(list, token))); continue; }
                if (harness.Id == "antigravity") { var host = new StackPanel(); list.Children.Add(host); states.Add(LoadAntigravityAsync(host, harness, api, token)); continue; }
                var (row, ready) = AuthRow(harness.Name, [(harness.UsageText, Muted)], harness, api, null, false, null, null, token); list.Children.Add(row); states.Add(ready);
            }
            await Task.WhenAll(states);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error)
        {
            list.Children.Clear(); list.Children.Add(Text(AppStrings.SettingsPages_LoadHarnessesAsync_2(error.Message), 13, Red, null, new Thickness(0, 10, 0, 0)));
            var retry = Capsule(AppStrings.SettingsPages_LoadHarnessesAsync_3, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); retry.HorizontalAlignment = HorizontalAlignment.Left; retry.Margin = new Thickness(0, 10, 0, 0); retry.FontWeight = FontWeights.Normal;
            retry.Click += (_, _) => _ = LoadHarnessesAsync(list, token); list.Children.Add(retry);
        }
    }

    // One AI-authentication row: names and lines | badge | (button) | chevron. slot is the Claude account slot the row reads ("2nd"; the first reads without a slot).
    // The row and its button open the login as a page in the right pane (settings-user-flow B17); label and limit go to its head.
    private (Grid Row, Task Ready) AuthRow(string name, IReadOnlyList<(string Text, Brush Color)> lines, HarnessAuthenticationOption harness, HarnessAuthenticationApi api, string? slot, bool signedOut, string? accountLabel, string? limitLine, CancellationToken token, bool showInstall = true)
    {
        var row = new Grid { Margin = new Thickness(0, 6, 0, 6), Background = Brushes.Transparent, Cursor = System.Windows.Input.Cursors.Hand };
        foreach (var width in new[] { new GridLength(1, GridUnitType.Star), GridLength.Auto, GridLength.Auto, GridLength.Auto, GridLength.Auto }) row.ColumnDefinitions.Add(new ColumnDefinition { Width = width });
        var names = new StackPanel { VerticalAlignment = VerticalAlignment.Center }; names.Children.Add(Text(name, 14, Ink, FontWeights.SemiBold));
        foreach (var (value, color) in lines) names.Children.Add(Text(value, 12, color, null, new Thickness(0, 2, 0, 0)));
        // harness-cli.md: the server's own sentence about the installed AI, shown as given on every row that has an install state.
        var installLine = Text("", 12, Muted, null, new Thickness(0, 2, 0, 0)); installLine.Visibility = Visibility.Collapsed; names.Children.Add(installLine);
        var installing = InstallLook.Spinner(new Thickness(0, 4, 0, 0)); names.Children.Add(installing);
        var badge = new ContentControl { VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 0, 0), Focusable = false }; Grid.SetColumn(badge, 1);
        var install = Capsule(HarnessCliInstall.DefaultLabel, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); install.FontWeight = FontWeights.Normal; install.VerticalAlignment = VerticalAlignment.Center; install.Margin = new Thickness(10, 0, 0, 0); install.Visibility = Visibility.Collapsed; Grid.SetColumn(install, 2);
        var action = Capsule("", Violet, Brushes.White); action.VerticalAlignment = VerticalAlignment.Center; action.Margin = new Thickness(10, 0, 0, 0); Grid.SetColumn(action, 3);
        var chevron = Glyph("\uE76C", 12, Secondary); chevron.Margin = new Thickness(10, 0, 0, 0); Grid.SetColumn(chevron, 4);
        row.Children.Add(names); row.Children.Add(badge); row.Children.Add(install); row.Children.Add(action); row.Children.Add(chevron);
        System.Windows.Automation.AutomationProperties.SetName(row, name); System.Windows.Automation.AutomationProperties.SetName(action, name);
        System.Windows.Automation.AutomationProperties.SetName(install, name + " " + HarnessCliInstall.DefaultLabel); System.Windows.Automation.AutomationProperties.SetAutomationId(install, "harness-install-" + harness.Id);
        var runner = new HarnessInstallRunner(api, harness.Id, harness.Install, token);
        var authRead = false;
        void Show(AuthenticationProgress value)
        {
            badge.Content = SettingsUi.Badge(value.Badge, value.Tone);
            action.Content = value.Action; action.Visibility = value.Action is null ? Visibility.Collapsed : Visibility.Visible;
        }
        // Not installed (or installing): the server refuses the login routes, so the row says so and does not read them.
        void ShowInstall()
        {
            var now = runner.Install;
            installLine.Text = runner.Error is { } error ? (now?.Message is { } known ? known + "\n" : "") + error : now?.Message ?? ""; installLine.Visibility = installLine.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            install.Visibility = showInstall && now is { CanPress: true } ? Visibility.Visible : Visibility.Collapsed; InstallLook.Style(install, runner);
            installLine.Foreground = InstallLook.Sentence(now); installing.Visibility = InstallLook.Spinning(now);
            if (!HarnessCliInstall.Ready(now)) { authRead = false; var state = HarnessRowState.FromInstall(now!); badge.Content = SettingsUi.Badge(state.Title, state.Tone == HarnessTone.Muted ? SettingsTone.Gray : SettingsTone.Orange); action.Visibility = Visibility.Collapsed; }
        }
        async Task ReadStateAsync()
        {
            if (!HarnessCliInstall.Ready(runner.Install)) { ShowInstall(); return; }
            Show(AuthenticationProgress.Checking);
            try { Show(AuthenticationProgress.From((await api.StatusAsync(harness.Id, token, slot)).Auth, loaded: true, signedOut: signedOut)); authRead = true; }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
            catch (Exception) { Show(AuthenticationProgress.Unknown); }
        }
        runner.Changed += () => { ShowInstall(); if (!!HarnessCliInstall.Ready(runner.Install) && !authRead && !runner.Running) _ = ReadStateAsync(); };
        install.Click += async (_, args) => { args.Handled = true; await runner.PressAsync(); };
        Task OpenAsync() => OpenLoginAsync(harness with { Install = runner.Install }, slot, harness.Id == "claude" && name != harness.Name ? harness.Name + " " + name : name, accountLabel, limitLine, signedOut);
        action.Click += async (_, args) => { args.Handled = true; await OpenAsync(); };
        row.MouseLeftButtonUp += async (_, _) => await OpenAsync();
        ShowInstall();
        if (showInstall) _ = runner.FollowAsync();
        return (row, ReadStateAsync());
    }

    // Claude: the two account slots when the server lists accounts, the old single row when GET /api/accounts answers 404 (older server),
    // and for any other read failure the reason with 一覧を更新 (never the old row, which would hide that the slots exist).
    private async Task LoadClaudeAsync(StackPanel host, HarnessAuthenticationOption harness, HarnessAuthenticationApi auth, CancellationToken token, Action reloadAll, string? resetNotice = null, bool resetUnavailable = false)
    {
        host.Children.Clear();
        if (resetNotice is not null)
            host.Children.Add(Text(resetNotice, 13, Muted, null, new Thickness(0, 6, 0, 6)));
        var accounts = new HarnessAccountsApi(workspace.Management.Api);
        Task Reload() => LoadClaudeAsync(host, harness, auth, token, reloadAll, resetNotice, resetUnavailable);

        async Task ResetAsync(string slot, ObservedAccountLimit[] observed)
        {
            var scopes = string.Join(AppStrings.ApprovalsWindow_Answered_5, observed.Select(limit => limit.Scope == "all" ? AppStrings.ClaudeReset_AllModels : limit.Scope));
            var confirmation = new ConfirmationWindow(AppStrings.ClaudeReset_Action, AppStrings.ClaudeReset_Confirm(AccountText.SlotName(slot), scopes), AppStrings.ClaudeReset_Action) { Owner = DialogOwner };
            if (confirmation.ShowDialog() != true || token.IsCancellationRequested) return;

            host.IsEnabled = false;
            try
            {
                var result = await accounts.ResetLimitsAsync(slot, observed, token);
                resetUnavailable = result is null;
                resetNotice = result switch
                {
                    null => AppStrings.ClaudeReset_Unavailable,
                    { ClearedScopes.Length: 0 } => AppStrings.ClaudeReset_Unchanged,
                    _ => AppStrings.ClaudeReset_Updated(result.ClearedScopes.Length, result.Limits.Length)
                };
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { resetNotice = AppStrings.ClaudeReset_Failed(error.Message); }
            finally { host.IsEnabled = true; }
            if (!token.IsCancellationRequested) await Reload();
        }

        async Task RemoveLoginAsync(string slot)
        {
            var confirmation = new ConfirmationWindow(AppStrings.ClaudeLogin_Remove, AppStrings.ClaudeLogin_RemoveConfirm(AccountText.SlotName(slot)), AppStrings.ClaudeLogin_Remove) { Owner = DialogOwner };
            if (confirmation.ShowDialog() != true || token.IsCancellationRequested) return;

            host.IsEnabled = false;
            try { resetNotice = await AccountLogin.RemoveAsync(workspace.Management.Api, slot, token) ? AppStrings.ClaudeLogin_Removed(AccountText.SlotName(slot)) : AppStrings.ClaudeLogin_RemoveUnavailable; }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { resetNotice = AppStrings.ClaudeLogin_RemoveFailed(error.Message); }
            finally { host.IsEnabled = true; }
            if (!token.IsCancellationRequested) await Reload();
        }

        Button Retry()
        {
            var retry = Capsule(AppStrings.SettingsPages_LoadHarnessesAsync_3, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); retry.HorizontalAlignment = HorizontalAlignment.Left; retry.Margin = new Thickness(0, 10, 0, 0); retry.FontWeight = FontWeights.Normal;
            retry.Click += (_, _) => _ = Reload(); return retry;
        }
        void Failed(string message) { host.Children.Add(Text(AppStrings.SettingsPages_LoadClaudeAsync_2(message), 13, Red, null, new Thickness(0, 10, 0, 0))); host.Children.Add(Retry()); }
        AccountsResponse? list;
        try { list = await accounts.ReadAsync(token); token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { Failed(error.Message); return; }
        if (list is null)
        {
            var (single, oldReady) = AuthRow(harness.Name, [(harness.UsageText, Muted)], harness, auth, null, false, null, null, token); host.Children.Add(single); await oldReady; return;
        }
        if (list.Claude is not { } claude) { Failed(AppStrings.SettingsPages_LoadClaudeAsync_3); return; }
        var now = DateTimeOffset.Now;
        // Mac ClaudeAccountsCard: the harness name with its member count on the right, the both-limited lines, then the slots as rows.
        var heading = new Grid { Margin = new Thickness(0, 6, 0, 0) }; heading.ColumnDefinitions.Add(new ColumnDefinition()); heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var usage = Text(harness.UsageText, 12, Muted); usage.VerticalAlignment = VerticalAlignment.Center; Grid.SetColumn(usage, 1);
        heading.Children.Add(Text(harness.Name, 14, Ink)); heading.Children.Add(usage); host.Children.Add(heading);
        if (harness.Install is not null) host.Children.Add(ClaudeInstall(harness, auth, token, reloadAll));
        foreach (var text in AccountText.CardBannerTexts(list, now))
        {
            var bar = Text("\u26A0 " + text, 12, Orange, null, new Thickness(0, 6, 0, 0)); System.Windows.Automation.AutomationProperties.SetName(bar, text); host.Children.Add(bar);
        }
        var seats = workspace.Bots.Select(bot => bot.Account).ToList();
        var ready = new List<Task>();
        foreach (var slot in claude.Slots)
        {
            if (slot.Slot is not ("1st" or "2nd")) continue;
            var lines = new List<(string Text, Brush Color)>();
            // #1117: the count of members running on this slot now, so 1つ目 + 2つ目 = the header; an older body without bot accounts says how many seats used it.
            lines.Add((AccountText.SlotUsers(seats, "claude", slot.Slot) is { } count ? AccountText.SlotUsersLine(count) : AccountText.SeatsCount(slot), Muted));
            var limit = AccountText.LimitLine(claude, slot, now); if (limit is not null) lines.Add((limit, Orange));
            // The contract asks that the Owner sees a slot whose history could not be shared (harness-accounts `history: separate`); the Mac has no line for it yet.
            if (slot.History == "separate") lines.Add((AppStrings.SettingsPages_LoadClaudeAsync_4, Muted));
            var (row, state) = AuthRow(AccountText.SlotName(slot.Slot), lines, harness, auth, slot.Slot == "1st" ? null : slot.Slot, slot.SignedOutAt is not null, AccountText.Login(slot), limit, token, showInstall: false);
            host.Children.Add(row); ready.Add(state);
            if (slot.LoggedIn == true)
            {
                var remove = Capsule(AppStrings.ClaudeLogin_Remove, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6));
                remove.HorizontalAlignment = HorizontalAlignment.Left;
                System.Windows.Automation.AutomationProperties.SetAutomationId(remove, $"claude-login-remove-{slot.Slot}");
                remove.Click += async (_, _) => await RemoveLoginAsync(slot.Slot);
                host.Children.Add(remove);
            }
            var observed = slot.ObserveLimits();
            if (resetUnavailable || observed.Length == 0) continue;
            var reset = Capsule(AppStrings.ClaudeReset_Action, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6));
            reset.HorizontalAlignment = HorizontalAlignment.Left;
            System.Windows.Automation.AutomationProperties.SetAutomationId(reset, $"claude-limit-reset-{slot.Slot}");
            reset.Click += async (_, _) => await ResetAsync(slot.Slot, observed);
            host.Children.Add(reset);
        }
        await Task.WhenAll(ready);
    }

    // Antigravity: the plain row, plus a limit line and a reset button while the account has a recorded individual-quota limit
    // (GET /api/accounts 'antigravity' row). An older body (404), a body without the row, or a failed read leaves the plain row; a failed read says why.
    private async Task LoadAntigravityAsync(StackPanel host, HarnessAuthenticationOption harness, HarnessAuthenticationApi auth, CancellationToken token, string? notice = null)
    {
        host.Children.Clear();
        var accounts = new HarnessAccountsApi(workspace.Management.Api);
        AccountSlot? slot = null; string? readFailure = null;
        try { slot = (await accounts.ReadAsync(token))?.Antigravity?.Slots.FirstOrDefault(item => item.Slot == "1st"); token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { readFailure = error.Message; }
        var limit = slot is null ? null : AccountText.AntigravityLimitLine(slot, DateTimeOffset.Now);
        var lines = new List<(string Text, Brush Color)> { (harness.UsageText, Muted) };
        if (limit is not null) lines.Add((limit, Orange));
        var (row, state) = AuthRow(harness.Name, lines, harness, auth, null, false, null, limit, token);
        host.Children.Add(row);
        var text = notice ?? readFailure;
        if (text is not null) host.Children.Add(Text(text, 13, readFailure is null ? Muted : Red, null, new Thickness(0, 6, 0, 6)));
        var observed = slot?.ObserveLimits() ?? [];
        if (observed.Length != 0)
        {
            var reset = Capsule(AppStrings.ClaudeReset_Action, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6));
            reset.HorizontalAlignment = HorizontalAlignment.Left;
            System.Windows.Automation.AutomationProperties.SetAutomationId(reset, "antigravity-limit-reset");
            reset.Click += async (_, _) =>
            {
                var scopes = string.Join(AppStrings.ApprovalsWindow_Answered_5, observed.Select(item => item.Scope == "all" ? AppStrings.ClaudeReset_AllModels : item.Scope));
                var confirmation = new ConfirmationWindow(AppStrings.ClaudeReset_Action, AppStrings.AntigravityReset_Confirm(scopes), AppStrings.ClaudeReset_Action) { Owner = DialogOwner };
                if (confirmation.ShowDialog() != true || token.IsCancellationRequested) return;
                host.IsEnabled = false; string message;
                try
                {
                    var result = await accounts.ResetLimitsAsync("1st", observed, token, "antigravity");
                    message = result switch { null => AppStrings.ClaudeReset_Unavailable, { ClearedScopes.Length: 0 } => AppStrings.ClaudeReset_Unchanged, _ => AppStrings.ClaudeReset_Updated(result.ClearedScopes.Length, result.Limits.Length) };
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
                catch (Exception error) { message = AppStrings.ClaudeReset_Failed(error.Message); }
                finally { host.IsEnabled = true; }
                if (!token.IsCancellationRequested) await LoadAntigravityAsync(host, harness, auth, token, message);
            };
            host.Children.Add(reset);
        }
        await state;
    }

    // Claude's two account rows share one install: the sentence and the button sit under the heading; a first install rebuilds the list so the account rows read their login.
    private UIElement ClaudeInstall(HarnessAuthenticationOption harness, HarnessAuthenticationApi auth, CancellationToken token, Action reloadAll)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 4, 0, 0) };
        var runner = new HarnessInstallRunner(auth, harness.Id, harness.Install, token);
        var line = Text("", 12, Muted); var installing = InstallLook.Spinner(new Thickness(0, 4, 0, 0)); var button = Capsule(HarnessCliInstall.DefaultLabel, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 6, 0, 0); button.FontWeight = FontWeights.Normal;
        System.Windows.Automation.AutomationProperties.SetAutomationId(button, "harness-install-claude");
        panel.Children.Add(line); panel.Children.Add(installing); panel.Children.Add(button);
        var blocked = !HarnessCliInstall.Ready(harness.Install);
        void Show()
        {
            line.Text = runner.Error is { } error ? (runner.Install?.Message is { } known ? known + "\n" : "") + error : runner.Install?.Message ?? "";
            button.Visibility = runner.Install is { CanPress: true } ? Visibility.Visible : Visibility.Collapsed; InstallLook.Style(button, runner);
            line.Foreground = InstallLook.Sentence(runner.Install); installing.Visibility = InstallLook.Spinning(runner.Install);
            if (blocked && !runner.Running && !!HarnessCliInstall.Ready(runner.Install)) reloadAll();
        }
        runner.Changed += Show; button.Click += async (_, _) => await runner.PressAsync();
        Show(); _ = runner.FollowAsync(); return panel;
    }

    // ---- 仕事の要約を書くAI ----
    // The summary-AI editor (Mac BackgroundAgentEditor): CLI, model and effort pickers drawn only from the model catalog.
    private async Task SummaryPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Summary); var form = new StackPanel(); page.Children.Add(form);
        var record = backgroundAgent ?? new BackgroundAgentRecord(null, null); var catalog = new Dictionary<string, HarnessModels>();
        string harness = record.Selection?.Harness ?? "codex", model = record.Selection?.Model ?? "", effort = record.Selection?.ReasoningEffort ?? "";
        string? savedText = null, errorText = null; var loading = true; var saving = false;
        void Render()
        {
            form.Children.Clear();
            if (loading) { form.Children.Add(Loading(AppStrings.SettingsPages_SummaryPageAsync_1)); return; }
            var draft = new BackgroundAgentSelection(harness, model, effort); var problem = BackgroundAgentChoices.Problem(catalog, draft);
            var efforts = BackgroundAgentChoices.Efforts(catalog, harness, model);
            if (record.Notice is { } retired) form.Children.Add(Text(retired, 13, Orange, null, new Thickness(20, 0, 20, 4)));
            var clis = BackgroundAgentChoices.Harnesses.Select(item => new FormOption(item.Id, item.Label)).ToList(); if (harness.Length == 0) clis.Insert(0, new("", AppStrings.SettingsPages_SummaryPageAsync_2));
            var cli = Picker("CLI", clis.ToArray(), harness, value => { harness = value; model = ""; effort = ""; Render(); });
            var models = new List<FormOption> { new("", AppStrings.SettingsPages_SummaryPageAsync_2) }; models.AddRange(BackgroundAgentChoices.Models(catalog, harness).Select(item => new FormOption(item.Id, item.Label)));
            if (model.Length != 0 && models.All(item => item.Id != model)) models.Add(new(model, AppStrings.SettingsPages_SummaryPageAsync_4(model)));
            var modelPicker = Picker(AppStrings.MemberEditors_ModelPicker_2, models.ToArray(), model, value => { model = value; if (!BackgroundAgentChoices.Efforts(catalog, harness, value).Contains(effort)) effort = ""; Render(); });
            var effortOptions = new List<FormOption> { new("", efforts.Length == 0 ? AppStrings.SettingsPages_SummaryPageAsync_6 : AppStrings.SettingsPages_SummaryPageAsync_2) }; effortOptions.AddRange(efforts.Select(item => new FormOption(item, EffortText.Label(item))));
            if (effort.Length != 0 && effortOptions.All(item => item.Id != effort)) effortOptions.Add(new(effort, AppStrings.SettingsPages_SummaryPageAsync_4(effort)));
            var effortPicker = Picker(AppStrings.MemberEditors_ModelPicker_3, effortOptions.ToArray(), effort, value => { effort = value; Render(); });
            form.Children.Add(FormSection(null, new GroupCard(cli, modelPicker, effortPicker), AppStrings.SettingsPages_SummaryPageAsync_10));
            if (problem is not null) form.Children.Add(Text(problem, 13, Red, null, new Thickness(20, 10, 20, 0)));
            if (record.Selection is { } stored && stored != draft) form.Children.Add(Text(AppStrings.SettingsPages_SummaryPageAsync_11(BackgroundAgentRecord.Describe(stored)), 13, Muted, null, new Thickness(20, 10, 20, 0)));
            var save = MainButton(saving ? AppStrings.SettingsPages_ProfilePageAsync_13 : AppStrings.EditorForm_SaveLabel_1); save.IsEnabled = !saving && problem is null;
            save.Click += async (_, _) => await SaveAsync(draft); form.Children.Add(save);
            if (savedText is not null) form.Children.Add(Text(savedText, 13, Muted, null, new Thickness(20, 10, 20, 0)));
            if (errorText is not null)
            {
                form.Children.Add(Text(errorText, 13, Red, null, new Thickness(20, 12, 20, 0)));
                var reload = Capsule(AppStrings.OnePasswordView_OnePasswordView_6, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); reload.HorizontalAlignment = HorizontalAlignment.Left; reload.Margin = new Thickness(20, 8, 0, 0); reload.FontWeight = FontWeights.Normal; reload.IsEnabled = !loading;
                reload.Click += async (_, _) => await LoadAsync(); form.Children.Add(reload);
            }
        }
        async Task LoadAsync()
        {
            loading = true; Render();
            try
            {
                var current = await workspace.Planning.BackgroundAgentAsync(token) ?? throw new BellApiException(AppStrings.SettingsPages_SummaryPageAsync_15);
                catalog = (await workspace.Management.Api.GetAsync<ModelsResponse>("/api/models", token)).Models; token.ThrowIfCancellationRequested();
                record = current;
                // A retired stored choice starts the form empty so the user picks one of the four; nothing is saved until they do.
                if (current.Notice is not null) { harness = ""; model = ""; effort = ""; }
                else if (current.Selection is { } selection) { harness = selection.Harness; model = selection.Model; effort = selection.ReasoningEffort; }
                errorText = null;
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { errorText = error.Message; }
            loading = false; Render();
        }
        async Task SaveAsync(BackgroundAgentSelection draft)
        {
            if (saving || Busy) return;
            saving = true; Busy = true; errorText = null; savedText = null; Render();
            try { record = await workspace.Planning.SaveBackgroundAgentAsync(record, draft, Token); savedText = AppStrings.SettingsPages_SummaryPageAsync_16; backgroundAgent = record; RefreshRows(); }
            catch (OperationCanceledException) when (Token.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                errorText = ErrorText(error);
                // A conflict (another screen saved) or a 5xx (saved, apply unconfirmed): show the stored value, keep the draft.
                if (error is BellApiException { Status: { } status } && ((int)status == 409 || (int)status >= 500))
                    try { record = await workspace.Planning.BackgroundAgentAsync(Token) ?? record; } catch (Exception) { /* the save error above stays; the stored value could not be re-read */ }
            }
            finally { saving = false; Busy = false; }
            Render();
        }
        await LoadAsync();
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_Routing, token, "routing");
    }
    private static Border Picker(string label, FormOption[] options, string selected, Action<string> changed)
    {
        var grid = new Grid { VerticalAlignment = VerticalAlignment.Center };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(110) }); grid.ColumnDefinitions.Add(new ColumnDefinition());
        var caption = Text(label, 13); caption.VerticalAlignment = VerticalAlignment.Center; grid.Children.Add(caption);
        var combo = new ComboBox { ItemsSource = options, DisplayMemberPath = nameof(FormOption.Label), SelectedValuePath = nameof(FormOption.Id), SelectedValue = selected, FontSize = 13, Padding = new Thickness(10, 5, 10, 5), HorizontalAlignment = HorizontalAlignment.Right, MinWidth = 220, MaxWidth = 360 };
        System.Windows.Automation.AutomationProperties.SetName(combo, label);
        combo.SelectionChanged += (_, _) => { if (combo.SelectedValue is string value && value != selected) changed(value); };
        Grid.SetColumn(combo, 1); grid.Children.Add(combo);
        return Row(grid);
    }

    private Border FeatureRowItem(FeatureSetting feature, Action? click = null)
    {
        var grid = new Grid(); grid.ColumnDefinitions.Add(new ColumnDefinition()); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var names = new StackPanel { VerticalAlignment = VerticalAlignment.Center }; names.Children.Add(Text(feature.Title, 14, Ink));
        if (feature.ApplyFailed) names.Children.Add(Text(feature.ErrorMessage, 12, Red, null, new Thickness(0, 3, 0, 0)));
        grid.Children.Add(names);
        var (badgeText, tone) = feature.ApplyFailed ? (AppStrings.SettingsPages_FeaturesPageAsync_3, SettingsTone.Orange) : feature.Status == "enabled" ? (AppStrings.SettingsPages_FeaturesPageAsync_4, SettingsTone.Green) : feature.Status == "disabled" ? (AppStrings.LatticeReminders_Draw_2, SettingsTone.Gray) : (AppStrings.FeatureEditor_InitializeAsync_7, SettingsTone.Gray);
        var badge = SettingsUi.Badge(badgeText, tone); badge.Margin = new Thickness(10, 0, 0, 0); Grid.SetColumn(badge, 1); grid.Children.Add(badge);
        var chevron = Glyph("\uE76C", 12, Secondary); chevron.Margin = new Thickness(10, 0, 0, 0); Grid.SetColumn(chevron, 2); grid.Children.Add(chevron);
        var row = FillRow(grid, click ?? (() => _ = OpenFeatureAsync(feature))); System.Windows.Automation.AutomationProperties.SetName(row, feature.Title);
        return row;
    }

    private async Task AppendFeatureSectionAsync(StackPanel page, string? heading, CancellationToken token, params string[] ids)
    {
        try
        {
            var list = features ?? await workspace.Planning.FeaturesAsync(token);
            token.ThrowIfCancellationRequested();
            features = list;
            var matched = ids.Select(id => list.FirstOrDefault(item => item.Id == id)).OfType<FeatureSetting>().ToArray();
            if (matched.Length == 0) return;
            var card = new StackPanel();
            if (heading is { Length: > 0 }) card.Children.Add(Text(heading, 13, Secondary, FontWeights.SemiBold));
            foreach (var feature in matched)
                card.Children.Add(FeatureRowItem(feature, feature.Id == OnePasswordItem.Id ? () => _ = OpenOnePasswordSubPageAsync(token) : null));
            var holder = Card(card); holder.Margin = new Thickness(0, 14, 0, 0); page.Children.Add(holder);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { page.Children.Add(Banner(error.Message)); }
    }

    private async Task OpenOnePasswordSubPageAsync(CancellationToken token)
    {
        var form = new StackPanel { Margin = new Thickness(20, 28, 20, 24), MaxWidth = 720 };
        ShowSubPage("1Password", new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, Reopen);
        FeatureSetting? feature;
        try { features = await workspace.Planning.FeaturesAsync(token); feature = features.FirstOrDefault(item => item.Id == OnePasswordItem.Id); token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { form.Children.Add(Banner(AppStrings.SettingsPages_OnePasswordPageAsync_1(error.Message))); return; }
        RefreshRows();
        if (feature is null) { form.Children.Add(Text(AppStrings.SettingsPages_OnePasswordPageAsync_2, 14, Secondary, null, new Thickness(0, 10, 0, 0))); return; }
        var view = onePassword = new OnePasswordView(workspace, feature, form, token, busy => Busy = busy, item => { features = [.. (features ?? []).Where(other => other.Id != item.Id), item]; RefreshRows(); });
        EventHandler clear = (_, _) => view.ClearToken(); Deactivated += clear; token.Register(() => Deactivated -= clear);
        await view.Ready;
    }

    // ---- 外部連携 (1Password + 通話連携) ----
    private async Task IntegrationsPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Integrations);
        var card = new StackPanel(); card.Children.Add(Text(AppStrings.SettingsPages_FeaturesPageAsync_1, 14, Muted));
        var holder = Card(card); holder.Margin = new Thickness(0, 6, 0, 0); page.Children.Add(holder);
        var line = Loading(AppStrings.FeatureEditor_InitializeAsync_1); card.Children.Add(line);
        try
        {
            var list = await workspace.Planning.FeaturesAsync(token); token.ThrowIfCancellationRequested(); card.Children.Remove(line);
            features = list; RefreshRows();
            foreach (var feature in list.Where(item => item.Id is OnePasswordItem.Id or "callBridge"))
                card.Children.Add(FeatureRowItem(feature, feature.Id == OnePasswordItem.Id ? () => _ = OpenOnePasswordSubPageAsync(token) : null));
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { card.Children.Remove(line); card.Children.Add(Text(error.Message, 13, Red, null, new Thickness(0, 10, 0, 0))); }
    }

    // ---- 詳細設定 (稼働中に数えない処理 + 診断連携) ----
    private async Task AdvancedPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Advanced);
        AddReminderDefault(page, token);
        var exclusionsCard = new StackPanel();
        var exGrid = new Grid(); exGrid.ColumnDefinitions.Add(new ColumnDefinition()); exGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var exTitles = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        exTitles.Children.Add(Text(SettingsPageInfo.Title(SettingsPage.Exclusions), 14, Ink));
        exTitles.Children.Add(Text(SettingsSummary.Exclusions(exclusions, exclusionsUnreadable).Line, 12, Secondary, null, new Thickness(0, 2, 0, 0)));
        exGrid.Children.Add(exTitles);
        var exChevron = Glyph("\uE76C", 12, Secondary); exChevron.Margin = new Thickness(10, 0, 0, 0); Grid.SetColumn(exChevron, 1); exGrid.Children.Add(exChevron);
        exclusionsCard.Children.Add(FillRow(exGrid, () => _ = SelectAsync(SettingsPage.Exclusions)));
        var exHolder = Card(exclusionsCard); exHolder.Margin = new Thickness(0, 6, 0, 0); page.Children.Add(exHolder);
        await AppendMemoryBudgetSectionAsync(page, token);
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_Diagnostics, token, "diagnostics");
    }

    private async Task AppendMemoryBudgetSectionAsync(StackPanel page, CancellationToken token)
    {
        var area = new StackPanel();
        page.Children.Add(area);
        MemoryBudgetRecord? record = null;
        ContainerMemoryInfo? containerInfo = null;
        try { record = await workspace.Planning.MemoryBudgetAsync(token); token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { area.Children.Add(Banner(error.Message)); return; }
        if (record is null) return;
        try { containerInfo = await workspace.Planning.ContainerMemoryInfoAsync(token); } catch { /* older server */ }

        static string FormatBytes(long? bytes) => bytes is > 0 ? $"{bytes.Value / (1024.0 * 1024 * 1024):0.#} GB" : "無制限";
        static TextBox FieldBox(string text, double width = 100) => new() { Text = text, Width = width, Padding = new Thickness(6, 3, 6, 3), HorizontalContentAlignment = HorizontalAlignment.Right };
        static Grid FieldRow(string label, TextBox box)
        {
            var g = new Grid(); g.ColumnDefinitions.Add(new ColumnDefinition()); g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            g.Children.Add(Text(label, 13, Ink)); Grid.SetColumn(box, 1); g.Children.Add(box); return g;
        }

        var limitBox = FieldBox(record.Settings.LimitGb is { } gb ? $"{gb:0.#}" : "", 120);
        var softBox = FieldBox(record.Settings.SoftPercent.ToString());
        var holdBox = FieldBox(record.Settings.HoldPercent.ToString());
        var idleBox = FieldBox(record.Settings.IdleMinutes.ToString());
        var status = Text("", 12, Secondary, null, new Thickness(0, 6, 0, 0));
        var errorArea = new StackPanel();

        var group = new GroupCard();
        if (containerInfo is not null)
        {
            var infoLine = $"現在のコンテナ上限: {FormatBytes(containerInfo.ContainerLimitBytes)}"
                + (containerInfo.HostTotalBytes is { } host ? $" / ホスト総メモリ: {FormatBytes(host)}（{containerInfo.MinGb}〜{containerInfo.MaxGb ?? 1024} GB）" : "");
            group.Add(Row(Text(infoLine, 12, Secondary)));
        }
        group.Add(Row(FieldRow("BellTeamに許すメモリ量 (GB・空欄で上限追従)", limitBox)));
        group.Add(Row(FieldRow("早期休止しきい値 SOFT (%)", softBox)));
        group.Add(Row(FieldRow("催促保留しきい値 HOLD (%)", holdBox)));
        group.Add(Row(FieldRow("通常時のアイドル休止 (分)", idleBox)));

        bool TryParseInputs(out double? limitGb, out int soft, out int hold, out int idle, out string? problem)
        {
            limitGb = null; soft = 55; hold = 70; idle = 10; problem = null;
            var rawLimit = limitBox.Text.Trim();
            if (rawLimit.Length > 0)
            {
                if (!double.TryParse(rawLimit, System.Globalization.CultureInfo.InvariantCulture, out var parsed) || parsed < 1 || parsed > 1024)
                { problem = "メモリ量 (GB) は 1〜1024 の数値または空欄にしてください。"; return false; }
                limitGb = parsed;
            }
            if (!int.TryParse(softBox.Text.Trim(), out soft) || soft < 10 || soft > 95) { problem = "SOFT は 10〜95 の整数で入力してください。"; return false; }
            if (!int.TryParse(holdBox.Text.Trim(), out hold) || hold < 15 || hold > 99) { problem = "HOLD は 15〜99 の整数で入力してください。"; return false; }
            if (soft >= hold) { problem = "SOFT は HOLD より小さくしてください。"; return false; }
            if (!int.TryParse(idleBox.Text.Trim(), out idle) || idle < 1 || idle > 1440) { problem = "アイドル休止時間は 1〜1440 分で入力してください。"; return false; }
            return true;
        }

        var actions = new StackPanel { Orientation = Orientation.Horizontal };
        var saveBtn = Capsule("設定を保存（即反映）", Violet, Brushes.White, 8, 13, new Thickness(12, 6, 12, 6));
        saveBtn.Click += async (_, _) =>
        {
            errorArea.Children.Clear(); status.Text = "";
            if (!TryParseInputs(out var limitGb, out var soft, out var hold, out var idle, out var problem)) { errorArea.Children.Add(Banner(problem!)); return; }
            saveBtn.IsEnabled = false;
            try
            {
                record = await workspace.Planning.SaveMemoryBudgetAsync(record, new MemoryBudgetValues(limitGb, soft, hold, idle), token);
                status.Text = "メモリ設定を保存しました（再起動なしで反映済み）。";
            }
            catch (Exception error) { errorArea.Children.Add(Banner(error.Message)); }
            finally { saveBtn.IsEnabled = true; }
        };
        actions.Children.Add(saveBtn);

        if (containerInfo?.Supported == true)
        {
            var applyBtn = Capsule("コンテナ上限を反映してBellTeamを再起動", Brushes.Transparent, Violet, 8, 13, new Thickness(12, 6, 12, 6));
            applyBtn.Margin = new Thickness(8, 0, 0, 0);
            applyBtn.Click += async (_, _) =>
            {
                errorArea.Children.Clear(); status.Text = "";
                if (!TryParseInputs(out var limitGb, out _, out _, out _, out var problem)) { errorArea.Children.Add(Banner(problem!)); return; }
                var label = limitGb is { } v ? $"{v:0.#} GB" : "無制限";
                if (new ConfirmationWindow("BellTeamを再起動しますか？", $"コンテナのメモリ上限を「{label}」へ変更してBellTeamを再起動します。起動に失敗した場合は自動的に元の設定へ戻ります。", "反映して再起動", "キャンセル") { Owner = DialogOwner }.ShowDialog() != true) return;
                applyBtn.IsEnabled = false;
                try
                {
                    var op = await workspace.Planning.ApplyContainerMemoryLimitAsync(limitGb, confirmContainerRestart: true, token);
                    status.Text = "コンテナの再起動を開始しました。反映を確認しています…";
                    for (var i = 0; i < 60 && !token.IsCancellationRequested; i++)
                    {
                        await Task.Delay(2000, token);
                        try
                        {
                            op = await workspace.Planning.ContainerMemoryOperationAsync(op.RequestId, token);
                            if (op.IsTerminal)
                            {
                                status.Text = op.Phase == "completed" ? "コンテナのメモリ上限を反映しました。" : $"反映に失敗しました（ロールバック: {op.Rollback}）。";
                                break;
                            }
                        }
                        catch (OperationCanceledException) when (token.IsCancellationRequested) { break; }
                        catch { /* restarting */ }
                    }
                }
                catch (Exception error) { errorArea.Children.Add(Banner(error.Message)); }
                finally { applyBtn.IsEnabled = true; }
            };
            actions.Children.Add(applyBtn);
        }

        group.Add(Row(actions));
        area.Children.Add(FormSection("メモリ管理", group, "保存のみの場合はソフト予算としきい値が即反映されます。コンテナ実上限の変更にはBellTeamの再起動が必要です。"));
        area.Children.Add(status);
        area.Children.Add(errorArea);
    }

    // 工程表の催促（既定）: the global default of the reminder switch (lattice screen-spec 工程表の設定, last paragraph). The server owns the value; a chart's own switch wins over it.
    private void AddReminderDefault(StackPanel page, CancellationToken token)
    {
        var model = new LatticeReminderModel(workspace.Management.Api, null, token); token.Register(model.Dispose);
        var toggle = Switch("#34C759"); System.Windows.Automation.AutomationProperties.SetName(toggle, AppStrings.LatticeReminders_DefaultLabel_1);
        System.Windows.Automation.AutomationProperties.SetAutomationId(toggle, "lattice-reminder-default-switch");
        var line = new Grid(); line.ColumnDefinitions.Add(new ColumnDefinition()); line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        line.Children.Add(Text(AppStrings.LatticeReminders_DefaultLabel_1, 14, Ink)); Grid.SetColumn(toggle, 1); line.Children.Add(toggle);
        var status = Text("", 13, Secondary, null, new Thickness(0)); var failed = Text(LatticeReminderModel.SaveFailure, 13, Red, null, new Thickness(0));
        var retry = Capsule(AppStrings.ApprovalsWindow_Toolbar_15, Brushes.Transparent, Violet, 8, 13, new Thickness(0, 4, 0, 4)); retry.HorizontalAlignment = HorizontalAlignment.Left;
        var statusRow = Row(status); var failedRow = Row(failed); var retryRow = Row(retry);
        // Click, not Checked: only the person's press asks the server; the model's own redraw never does.
        toggle.Click += (_, _) => { if (toggle.IsChecked is { } next) _ = model.SetAsync(next); };
        retry.Click += (_, _) => model.Refresh();
        void Draw()
        {
            toggle.IsChecked = model.Confirmed == true; toggle.IsEnabled = model.Ready;
            status.Text = model.Status; statusRow.Visibility = model.Status.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            failedRow.Visibility = model.SaveFailed ? Visibility.Visible : Visibility.Collapsed;
            retryRow.Visibility = model.CanRetry ? Visibility.Visible : Visibility.Collapsed;
        }
        model.Changed += Draw; Draw();
        page.Children.Add(FormSection(null, new GroupCard(Row(line), statusRow, failedRow, retryRow), AppStrings.LatticeReminders_DefaultNote_1));
        model.Refresh();
    }

    // The existing FeatureEditor, hosted in the pane. Secrets are cleared when the app window loses focus and when the editor closes.
    private async Task OpenFeatureAsync(FeatureSetting feature)
    {
        var editor = new FeatureEditor(workspace, feature.Id, feature.Title); embedded = editor;
        var content = editor.AsPage(Reopen, keepActions: true);
        ShowSubPage(feature.Title, content, Reopen);
        if (Window.GetWindow(pane) is { } host) { EventHandler clear = (_, _) => editor.ClearSecrets(); host.Deactivated += clear; editor.Closed += (_, _) => host.Deactivated -= clear; }
        await editor.InitializeAsync();
    }

    // ---- 1Password ----
    // Its own item (B8). The token is cleared when the page goes away (lifetime) and when the app window loses focus.
    private OnePasswordView? onePassword;
    private async Task OnePasswordPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.OnePassword); var form = new StackPanel(); page.Children.Add(form);
        FeatureSetting? feature;
        try { features = await workspace.Planning.FeaturesAsync(token); feature = features.FirstOrDefault(item => item.Id == OnePasswordItem.Id); token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { form.Children.Add(Banner(AppStrings.SettingsPages_OnePasswordPageAsync_1(error.Message))); return; }
        RefreshRows();
        if (feature is null) { form.Children.Add(Text(AppStrings.SettingsPages_OnePasswordPageAsync_2, 14, Secondary, null, new Thickness(0, 10, 0, 0))); return; }
        var view = onePassword = new OnePasswordView(workspace, feature, form, token, busy => Busy = busy, item => { features = [.. (features ?? []).Where(other => other.Id != item.Id), item]; RefreshRows(); });
        EventHandler clear = (_, _) => view.ClearToken(); Deactivated += clear; token.Register(() => Deactivated -= clear);
        await view.Ready;
    }
    // Render seam: opens the 1Password page in a named state ("checking" and "success" need a PATCH the mock never serves).
    internal async Task OpenOnePasswordForRender(string scene)
    {
        await SelectAsync(SettingsPage.OnePassword);
        onePassword!.ShowForRender(scene);
    }

    // ---- 通知 ----
    // Windows has no push registration: this PC gets toasts while the app runs. So two of the Mac's four states apply (B9):
    // 届きます with no button, or 届きません with the one main button 「この端末で受け取る」 (and its failure right under it).
    private async Task NotificationsPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Notifications);
        if (notifications is null) { page.Children.Add(Text(AppStrings.SettingsPages_NotificationsPage_1, 14, Secondary, null, new Thickness(0, 6, 0, 0))); }
        else
        {
            var area = new StackPanel(); page.Children.Add(area);
            void Render()
            {
                RefreshRows(); area.Children.Clear();
                if (notifications.Enabled)
                {
                    area.Children.Add(Text(AppStrings.SettingsPages_NotificationsPage_2, 14, Secondary, null, new Thickness(0, 6, 0, 0)));
                    var off = Capsule(AppStrings.SettingsPages_NotificationsPage_3, Brushes.Transparent, Red, 8, 13, new Thickness(0, 4, 0, 4)); off.HorizontalAlignment = HorizontalAlignment.Left; off.Margin = new Thickness(0, 10, 0, 0);
                    off.Click += async (_, _) => { off.IsEnabled = false; await notifications.SetEnabledAsync(false); Render(); };
                    area.Children.Add(off); return;
                }
                var receive = MainButton(AppStrings.SettingsPages_NotificationsPage_4);
                receive.Click += async (_, _) => { receive.IsEnabled = false; receive.Content = AppStrings.SettingsPages_NotificationsPage_5; await notifications.SetEnabledAsync(true); Render(); };
                area.Children.Add(receive);
                if (notifications.Error is { } error) area.Children.Add(Banner(error));
            }
            Render();
        }
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_ServerNotifications, token, "notifications");
    }

    // ---- 接続 ----
    private async Task ConnectionPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Connection);
        var host = new Uri(workspace.Server).Host; var cloudflare = workspace.AuthMode == "cloudflare";
        page.Children.Add(FormSection(AppStrings.SettingsPages_ConnectionPageAsync_1, new GroupCard(Row(LabeledRow(AppStrings.SettingsPages_ConnectionPageAsync_2, host.Length == 0 ? AppStrings.FeatureEditor_InitializeAsync_7 : host)), Row(LabeledRow(AppStrings.SettingsPages_ConnectionPageAsync_4, cloudflare ? "Cloudflare Access" : AppStrings.SettingsPages_ConnectionPageAsync_5)))));
        // B15: changing the server also stops this PC's notifications, so it asks first.
        Action? change = changeServer is null ? null : () => { var ask = new ConfirmationWindow(AppStrings.LatticeWindow_LatticeChartPage_3, AppStrings.SettingsPages_ConnectionPageAsync_2_2, AppStrings.SettingsPages_ConnectionPageAsync_3) { Owner = DialogOwner }; if (ask.ShowDialog() == true) changeServer(); };
        page.Children.Add(FormSection(null, new GroupCard(Row(IconButtonRow("\uE895", AppStrings.SettingsPages_ConnectionPageAsync_6, Violet, change))), AppStrings.SettingsPages_ConnectionPageAsync_7));
        if (cloudflare) page.Children.Add(FormSection(null, new GroupCard(Row(IconButtonRow("", AppStrings.SettingsPages_ConnectionPageAsync_8, Red, signOut)))));
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_Cloudflare, token, "cloudflare");
    }

    // ---- 表示 ----
    private async Task DisplayPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Display);
        var store = new SettingsStore(SettingsStore.UserDirectory); var notice = new StackPanel();
        ConversationOpening current;
        try { current = store.Load().ConversationOpening; }
        catch (Exception error) { current = ConversationOpening.Rise; notice.Children.Add(Banner(AppStrings.SettingsPages_DisplayPage_1(error.Message))); }
        var group = new GroupCard(Row(Text(AppStrings.SettingsPages_DisplayPage_2, 13)));
        var checks = new Dictionary<ConversationOpening, TextBlock>();
        foreach (var (option, label) in new[] { (ConversationOpening.Rise, AppStrings.SettingsEditors_DisplayChoiceText_2), (ConversationOpening.Fade, AppStrings.SettingsEditors_DisplayChoiceText_1) })
        {
            var line = new Grid { Background = Brushes.Transparent, Cursor = System.Windows.Input.Cursors.Hand }; line.ColumnDefinitions.Add(new ColumnDefinition()); line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            line.Children.Add(Text(label, 13)); var check = Glyph("", 14, Violet); check.Visibility = option == current ? Visibility.Visible : Visibility.Hidden; Grid.SetColumn(check, 1); line.Children.Add(check); checks[option] = check;
            System.Windows.Automation.AutomationProperties.SetName(line, label);
            line.MouseLeftButtonUp += (_, _) =>
            {
                notice.Children.Clear();
                try { store.Save(store.Load() with { ConversationOpening = option }); DisplayPreference.Current = option; foreach (var (key, mark) in checks) mark.Visibility = key == option ? Visibility.Visible : Visibility.Hidden; }
                catch (Exception error) { notice.Children.Add(Banner(AppStrings.SettingsPages_DisplayPage_5(error.Message))); }
            };
            group.Add(Row(line));
        }
        page.Children.Add(FormSection(AppStrings.SettingsPages_DisplayPage_2, group, AppStrings.SettingsPages_DisplayPage_7)); page.Children.Add(notice);
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_ThinkingDisplay, token, "thinkingDisplay");
    }

    // ---- 利用と課金 ----
    // a540: the account of this PC: Google sign-in, the QR a paying phone reads, the end of the paid period, 再確認, サインアウト. Nothing is sold here.
    private Task BillingPage()
    {
        var page = NewPage(SettingsPage.Billing);
        var account = new AccountView(AccountStore.Local, deleteAccount is null ? null : AskDeleteAccount); lifetime!.Token.Register(account.Dispose);
        var notice = new StackPanel(); var card = new StackPanel(); card.Children.Add(account);
        card.Children.Add(OpenLink(AppStrings.SettingsPages_BillingPage_1, PrivacyPolicyUrl, message => { notice.Children.Clear(); notice.Children.Add(Banner(message)); }));
        card.Children.Add(OpenLink(AppStrings.SettingsPages_BillingPage_2, SupportUrl, message => { notice.Children.Clear(); notice.Children.Add(Banner(message)); }));
        card.Children.Add(notice);
        var holder = Card(card); holder.Margin = new Thickness(0, 16, 0, 0); page.Children.Add(holder);
        return Task.CompletedTask;
    }

    // a540: the confirmation is asked here (the page owns the dialog); the deletion itself is the main window's.
    private void AskDeleteAccount()
    {
        if (new ConfirmationWindow(AccountDeletionText.ConfirmTitle, AccountDeletionText.ConfirmBody(AccountDeletionText.Subscription), AccountDeletionText.ConfirmYes, AccountDeletionText.ConfirmNo) { Owner = DialogOwner }.ShowDialog() == true) deleteAccount!();
    }

    // ---- アップデート ----
    private Task UpdatePageAsync()
    {
        var content = new UpdateContent(workspace); updateContent = content; pane.Content = content;
        return content.RefreshAsync();
    }

    // ---- このアプリについて ----
    private Task AboutPage()
    {
        var page = NewPage(SettingsPage.About);
        // B16: the server is shown on 接続 only.
        page.Children.Add(FormSection(null, new GroupCard(Row(LabeledRow(AppStrings.SettingsPages_AboutPage_1, VersionText)))));
        return Task.CompletedTask;
    }

    // ---- 全体停止 ----
    private async Task StopPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Stop); var area = new StackPanel(); page.Children.Add(area);
        var api = workspace.Planning; var current = control; var loading = true; var updating = false; string? readError = null, actionNote = null;
        void Render()
        {
            area.Children.Clear(); var group = new GroupCard();
            if (current is { } now)
            {
                var toggle = Switch("#FF3B30"); toggle.IsChecked = now.Paused; toggle.IsEnabled = !updating; System.Windows.Automation.AutomationProperties.SetName(toggle, AppStrings.SettingsPages_StopPageAsync_1);
                var title = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
                var mark = new Grid { Width = 16, Height = 16 }; mark.Children.Add(new System.Windows.Shapes.Ellipse { Fill = Red }); mark.Children.Add(new Border { Width = 6, Height = 6, CornerRadius = new CornerRadius(1), Background = Brushes.White });
                title.Children.Add(mark); title.Children.Add(Text(AppStrings.SettingsPages_StopPageAsync_1, 13, Red, FontWeights.SemiBold, new Thickness(8, 0, 0, 0)));
                var line = new Grid(); line.ColumnDefinitions.Add(new ColumnDefinition()); line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); line.Children.Add(title); Grid.SetColumn(toggle, 1); line.Children.Add(toggle);
                toggle.Click += async (_, _) => await SetAsync(toggle.IsChecked == true);
                group.Add(Row(line)); group.Add(Row(Text(now.StatusText, 14, now.Alert ? Red : Secondary)));
                if (now.UnconfirmedText is { } members) group.Add(Row(Text(members, 14, Red)));
                if (now.CanRefresh) { var refresh = Capsule(AppStrings.GoalViews_Render_10, Brushes.Transparent, Violet, 8, 13, new Thickness(0, 4, 0, 4)); refresh.HorizontalAlignment = HorizontalAlignment.Left; refresh.IsEnabled = !loading && !updating; refresh.Click += async (_, _) => await ReadAsync(); group.Add(Row(refresh)); }
            }
            else if (!loading)
            {
                var failure = new StackPanel(); failure.Children.Add(Banner(AppStrings.SettingsPages_StopPageAsync_4));
                if (readError is not null) failure.Children.Add(Text(readError, 12, Secondary, null, new Thickness(0, 4, 0, 0)));
                group.Add(Row(failure));
                var again = Capsule(AppStrings.SettingsPages_StopPageAsync_5, Brushes.Transparent, Violet, 8, 13, new Thickness(0, 4, 0, 4)); again.HorizontalAlignment = HorizontalAlignment.Left; again.Click += async (_, _) => await ReadAsync(); group.Add(Row(again));
            }
            if (loading || updating) group.Add(Row(Text(AppStrings.FeatureEditor_InitializeAsync_1, 13, Secondary)));
            if (actionNote is not null) { var failure = new StackPanel(); failure.Children.Add(Banner(AppStrings.SettingsPages_StopPageAsync_7)); failure.Children.Add(Text(actionNote, 12, Secondary, null, new Thickness(0, 4, 0, 0))); group.Add(Row(failure)); }
            if (current is not null && readError is not null) group.Add(Row(Banner(AppStrings.SettingsPages_StopPageAsync_8(readError))));
            area.Children.Add(FormSection(null, group, AppStrings.SettingsPages_StopPageAsync_9));
        }
        async Task ReadAsync()
        {
            loading = true; readError = null; Render();
            try { current = (await api.AiControlAsync(token)).Control; token.ThrowIfCancellationRequested(); ShowControl(current); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { readError = error.Message; }
            loading = false; Render();
        }
        async Task SetAsync(bool paused)
        {
            if (updating || current is null || current.Paused == paused) { Render(); return; }
            updating = true; actionNote = null; Render();
            try { current = (await api.SetAiControlAsync(paused, token)).Control; ShowControl(current); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                // The PATCH is not resent; only the current value is read again.
                try { current = (await api.AiControlAsync(token)).Control; ShowControl(current); actionNote = AiControl.FailureNote((int?)(error as BellApiException)?.Status, current.State); }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
                catch (Exception) { actionNote = error.Message; }
            }
            updating = false; Render();
        }
        if (current is not null) { loading = false; Render(); }
        await ReadAsync();
    }
}
