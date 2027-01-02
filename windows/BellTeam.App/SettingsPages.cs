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
    private static StackPanel CardTitle(string glyph, string title, double size = 13)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal };
        line.Children.Add(Glyph(glyph, size, Ink)); line.Children.Add(Text(title, size, Ink, FontWeights.SemiBold, new Thickness(8, 0, 0, 0)));
        return line;
    }
    private static Border FillRow(UIElement content, Action? click)
    {
        var row = new Border { Child = content, Background = Fill, CornerRadius = new CornerRadius(8), Padding = new Thickness(12, 10, 12, 10), Margin = new Thickness(0, 8, 0, 0), Cursor = click is null ? null : System.Windows.Input.Cursors.Hand };
        if (click is not null) { row.MouseLeftButtonUp += (_, _) => click(); row.Focusable = true; row.KeyDown += (_, e) => { if (e.Key is System.Windows.Input.Key.Enter or System.Windows.Input.Key.Space) { click(); e.Handled = true; } }; }
        return row;
    }
    private static Button OpenLink(string label, string url, Action<string> failed)
    {
        var button = Capsule(label, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 8, 0, 0); button.FontWeight = FontWeights.Normal;
        button.Click += (_, _) => { try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch (Exception error) { failed(AppStrings.OnePasswordView_LinkButton_1(UserError.Text(error))); } };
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
        catch (Exception error) { content.Children.Clear(); content.Children.Add(Banner(UserError.Text(error))); }
    }

    // ---- チームの決まり ----
    // A visible SECTION heading, then one card per rule headed by its RULE id with every clause under its badge; 編集する opens the full text.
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
            {
                content.Children.Add(Text("SECTION " + section.Topic, 16, Ink, FontWeights.Bold, new Thickness(0, 22, 0, 0)));
                if (section.Note is { } note) content.Children.Add(Text(note, 13, Secondary, null, new Thickness(0, 4, 0, 0)));
                foreach (var rule in section.Rules)
                {
                    var card = new StackPanel();
                    card.Children.Add(Text("RULE " + rule.Id, 14, Ink, FontWeights.SemiBold));
                    foreach (var clause in rule.Clauses)
                    {
                        var line = new Grid { Margin = new Thickness(0, 8, 0, 0) }; line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); line.ColumnDefinitions.Add(new ColumnDefinition());
                        var kind = SettingsUi.Badge(clause.Label, clause.Keyword is "NEVER" ? SettingsTone.Red : clause.Keyword is "EXCEPT" ? SettingsTone.Orange : clause.Keyword is "FACT" or "WHY" or "PURPOSE" ? SettingsTone.Violet : SettingsTone.Gray); kind.VerticalAlignment = VerticalAlignment.Top; kind.Margin = new Thickness(0, 0, 10, 0);
                        var body = Text(clause.Text, 14, Ink); Grid.SetColumn(body, 1);
                        line.Children.Add(kind); line.Children.Add(body); card.Children.Add(line);
                    }
                    var holder = Card(card); holder.Margin = new Thickness(0, 10, 0, 0); content.Children.Add(holder);
                }
            }
            if (document.PlainLines.Count != 0) { var plain = Card(Text(string.Join("\n", document.PlainLines), 13, Ink)); plain.Margin = new Thickness(0, 14, 0, 0); content.Children.Add(plain); }
            edit.IsEnabled = true; edit.Click += (_, _) => OpenRulesEditor(text);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (rulesText is null) { rulesUnreadable = true; RefreshRows(); }
            content.Children.Clear(); content.Children.Add(Banner(AppStrings.SettingsPages_RulesPageAsync_4(UserError.Text(error))));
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
        // The key card does not wait for the rows (one slow AI would hide it). Listed only for a seat that may use OpenCode; the title and state are the server's.
        await Task.WhenAll(LoadHarnessesAsync(list, token), AppendFeatureSectionAsync(page, null, token, "openCodeCredit"));
    }

    private async Task LoadHarnessesAsync(StackPanel list, CancellationToken token, string? notice = null, (string Harness, string Slot)? resetUnavailable = null)
    {
        list.Children.Clear();
        if (notice is not null) list.Children.Add(Text(notice, 13, Muted, null, new Thickness(0, 6, 0, 6)));
        var loading = Loading(AppStrings.SettingsPages_LoadHarnessesAsync_1);
        list.Children.Add(loading);

        Task Reload() => LoadHarnessesAsync(list, token, notice, resetUnavailable);
        void ShowReadError(string message)
        {
            list.Children.Add(Text(message, 13, Red, null, new Thickness(0, 10, 0, 0)));
            var retry = Capsule(AppStrings.SettingsPages_LoadHarnessesAsync_3, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6));
            retry.HorizontalAlignment = HorizontalAlignment.Left;
            retry.Margin = new Thickness(0, 10, 0, 0);
            retry.FontWeight = FontWeights.Normal;
            retry.Click += (_, _) => _ = Reload();
            list.Children.Add(retry);
        }

        var auth = new HarnessAuthenticationApi(workspace.Management.Api);
        var accounts = new HarnessAccountsApi(workspace.Management.Api);
        HarnessAuthenticationOption[] harnesses;
        try { harnesses = (await auth.ListAsync(token)).Harnesses; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error)
        {
            list.Children.Remove(loading);
            ShowReadError(AppStrings.SettingsPages_LoadHarnessesAsync_2(UserError.Text(error)));
            return;
        }

        AccountsResponse? snapshot = null;
        string? accountError = null;
        try { snapshot = await accounts.ReadAsync(token); token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { accountError = UserError.Text(error); }
        list.Children.Remove(loading);

        var states = new List<Task>();
        foreach (var harness in harnesses)
        {
            var slots = snapshot?.FindHarness(harness.Id);
            if (harness.Id == "claude" && (accountError is not null || snapshot is not null && slots is null))
            {
                ShowReadError(AppStrings.SettingsPages_LoadClaudeAsync_2(accountError ?? AppStrings.SettingsPages_LoadClaudeAsync_3));
                continue;
            }
            if (harness.Id == "claude" && slots is not null)
            {
                states.Add(ShowClaudeAsync(list, harness, auth, snapshot!, slots, token, Reload, AddReset));
                continue;
            }
            if (slots is null)
            {
                var (row, ready) = AuthRow(harness.Name, [(harness.UsageText, Muted)], harness, auth, null, false, null, null, token);
                list.Children.Add(row); states.Add(ready);
                continue;
            }
            foreach (var slot in slots.Slots)
            {
                var limitLines = slot.Limits.Select(AccountText.ScopedLimitText).ToArray();
                var lines = new List<(string Text, Brush Color)> { (harness.UsageText, Muted) };
                lines.AddRange(limitLines.Select(line => (line, Orange)));
                var (row, ready) = AuthRow(harness.Name, lines, harness, auth, slot.Slot == "1st" ? null : slot.Slot,
                    slot.SignedOutAt is not null, AccountText.Login(slot), JoinLimits(limitLines), token);
                list.Children.Add(row); states.Add(ready);
                AddReset(harness, slot);
            }
        }
        if (accountError is not null && harnesses.All(harness => harness.Id != "claude")) ShowReadError(accountError);
        await Task.WhenAll(states);

        void AddReset(HarnessAuthenticationOption harness, AccountSlot slot)
        {
            var observed = slot.ObserveLimits();
            if (observed.Length == 0 || resetUnavailable == (harness.Id, slot.Slot)) return;
            var reset = Capsule(AppStrings.ClaudeReset_Action, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6));
            reset.HorizontalAlignment = HorizontalAlignment.Left;
            var id = harness.Id == "antigravity" ? "antigravity-limit-reset" : $"{harness.Id}-limit-reset-{slot.Slot}";
            System.Windows.Automation.AutomationProperties.SetAutomationId(reset, id);
            reset.Click += async (_, _) =>
            {
                var slotName = AccountText.SlotName(slot.Slot);
                var scopes = string.Join(AppStrings.ApprovalsWindow_Answered_5, observed.Select(item => AccountText.ScopeLabel(item.Scope)));
                var message = harness.Id switch
                {
                    "claude" => AppStrings.ClaudeReset_Confirm(slotName, scopes),
                    "antigravity" => AppStrings.AntigravityReset_Confirm(scopes),
                    _ => $"{harness.Name} · {slotName}\n{scopes}"
                };
                var confirmation = new ConfirmationWindow(AppStrings.ClaudeReset_Action, message, AppStrings.ClaudeReset_Action) { Owner = DialogOwner };
                if (confirmation.ShowDialog() != true || token.IsCancellationRequested) return;
                list.IsEnabled = false;
                string resultText;
                var unavailable = resetUnavailable;
                try
                {
                    var result = await accounts.ResetLimitsAsync(slot.Slot, observed, token, harness.Id);
                    if (result is null) unavailable = (harness.Id, slot.Slot);
                    resultText = result switch
                    {
                        null => AppStrings.ClaudeReset_Unavailable,
                        { ClearedScopes.Length: 0 } => AppStrings.ClaudeReset_Unchanged,
                        _ => AppStrings.ClaudeReset_Updated(result.ClearedScopes.Length, result.Limits.Length)
                    };
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
                catch (Exception error) { resultText = AppStrings.ClaudeReset_Failed(UserError.Text(error)); }
                finally { list.IsEnabled = true; }
                if (!token.IsCancellationRequested) await LoadHarnessesAsync(list, token, resultText, unavailable);
            };
            list.Children.Add(reset);
        }
    }

    private static string? JoinLimits(IEnumerable<string> limits)
    {
        var joined = string.Join(Environment.NewLine, limits);
        return joined.Length == 0 ? null : joined;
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
        if (harness.Login is { } inline)
        {
            // Inline row: its state comes with the list, nothing to read, install or open.
            var progress = AuthenticationProgress.FromLogin(inline);
            badge.Content = SettingsUi.Badge(progress.Badge, progress.Tone); action.Visibility = Visibility.Collapsed; chevron.Visibility = Visibility.Collapsed; row.Cursor = System.Windows.Input.Cursors.Arrow;
            if (!string.IsNullOrEmpty(inline.Notice)) names.Children.Add(Text(inline.Notice, 12, Orange, null, new Thickness(0, 2, 0, 0)));
            return (row, Task.CompletedTask);
        }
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

    private async Task ShowClaudeAsync(StackPanel host, HarnessAuthenticationOption harness, HarnessAuthenticationApi auth,
        AccountsResponse list, AccountHarness claude, CancellationToken token, Func<Task> reload, Action<HarnessAuthenticationOption, AccountSlot> addReset)
    {
        async Task RemoveLoginAsync(string slot)
        {
            var confirmation = new ConfirmationWindow(AppStrings.ClaudeLogin_Remove, AppStrings.ClaudeLogin_RemoveConfirm(AccountText.SlotName(slot)), AppStrings.ClaudeLogin_Remove) { Owner = DialogOwner };
            if (confirmation.ShowDialog() != true || token.IsCancellationRequested) return;

            host.IsEnabled = false;
            string notice;
            try { notice = await AccountLogin.RemoveAsync(workspace.Management.Api, slot, token) ? AppStrings.ClaudeLogin_Removed(AccountText.SlotName(slot)) : AppStrings.ClaudeLogin_RemoveUnavailable; }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { notice = AppStrings.ClaudeLogin_RemoveFailed(UserError.Text(error)); }
            finally { host.IsEnabled = true; }
            if (!token.IsCancellationRequested) await LoadHarnessesAsync(host, token, notice);
        }

        var heading = new Grid { Margin = new Thickness(0, 6, 0, 0) }; heading.ColumnDefinitions.Add(new ColumnDefinition()); heading.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var usage = Text(harness.UsageText, 12, Muted); usage.VerticalAlignment = VerticalAlignment.Center; Grid.SetColumn(usage, 1);
        heading.Children.Add(Text(harness.Name, 14, Ink)); heading.Children.Add(usage); host.Children.Add(heading);
        if (harness.Install is not null) host.Children.Add(ClaudeInstall(harness, auth, token, () => _ = reload()));
        foreach (var text in AccountText.CardBannerTexts(list, DateTimeOffset.Now))
        {
            var bar = Text("\u26A0 " + text, 12, Orange, null, new Thickness(0, 6, 0, 0)); System.Windows.Automation.AutomationProperties.SetName(bar, text); host.Children.Add(bar);
        }
        var seats = workspace.Bots.Select(bot => bot.Account).ToList();
        var ready = new List<Task>();
        foreach (var slot in claude.Slots)
        {
            if (slot.Slot is not ("1st" or "2nd")) continue;
            var lines = new List<(string Text, Brush Color)>();
            lines.Add((AccountText.SlotUsers(seats, "claude", slot.Slot) is { } count ? AccountText.SlotUsersLine(count) : AccountText.SeatsCount(slot), Muted));
            var limits = slot.Limits.Select(AccountText.ScopedLimitText).ToArray();
            lines.AddRange(limits.Select(line => (line, Orange)));
            if (slot.History == "separate") lines.Add((AppStrings.SettingsPages_LoadClaudeAsync_4, Muted));
            var (row, state) = AuthRow(AccountText.SlotName(slot.Slot), lines, harness, auth, slot.Slot == "1st" ? null : slot.Slot, slot.SignedOutAt is not null, AccountText.Login(slot), JoinLimits(limits), token, showInstall: false);
            host.Children.Add(row); ready.Add(state);
            if (slot.LoggedIn == true && harness.Removable != false)
            {
                var remove = Capsule(AppStrings.ClaudeLogin_Remove, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6));
                remove.HorizontalAlignment = HorizontalAlignment.Left;
                System.Windows.Automation.AutomationProperties.SetAutomationId(remove, $"claude-login-remove-{slot.Slot}");
                remove.Click += async (_, _) => await RemoveLoginAsync(slot.Slot);
                host.Children.Add(remove);
            }
            addReset(harness, slot);
        }
        await Task.WhenAll(ready);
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
        var listed = workspace.Harnesses; string? trialTerms = null;
        string harness = record.Selection?.Harness ?? HarnessList.Default(listed.Choices(HarnessList.Background, BackgroundAgentChoices.Harnesses, null), "codex"), model = record.Selection?.Model ?? "", effort = record.Selection?.ReasoningEffort ?? "";
        // one-send.machine.json and stale-read.machine.json
        var loading = new OneSend { Sending = true }; var saving = new OneSend();
        string? savedText = null, errorText = null;
        void Render()
        {
            form.Children.Clear();
            if (loading.Sending) { form.Children.Add(Loading(AppStrings.SettingsPages_SummaryPageAsync_1)); return; }
            var draft = new BackgroundAgentSelection(harness, model, effort); var problem = BackgroundAgentChoices.Problem(catalog, draft);
            var efforts = BackgroundAgentChoices.Efforts(catalog, harness, model);
            if (record.Notice is { } retired) form.Children.Add(Text(retired, 13, Orange, null, new Thickness(20, 0, 20, 4)));
            var clis = listed.Choices(HarnessList.Background, BackgroundAgentChoices.Harnesses, harness).Select(item => new FormOption(item.Id, listed.Answered && item.Retired ? AppStrings.MemberEditors_ModelPicker_1(item.Label) : item.Label)).ToList(); if (harness.Length == 0) clis.Insert(0, new("", AppStrings.SettingsPages_SummaryPageAsync_2));
            var cli = Picker("CLI", clis.ToArray(), harness, value => { harness = value; model = ""; effort = ""; Render(); });
            var models = new List<FormOption> { new("", AppStrings.SettingsPages_SummaryPageAsync_2) }; models.AddRange(BackgroundAgentChoices.Models(catalog, harness).Select(item => new FormOption(item.Id, item.Label)));
            if (model.Length != 0 && models.All(item => item.Id != model)) models.Add(new(model, AppStrings.SettingsPages_SummaryPageAsync_4(model)));
            var modelPicker = Picker(AppStrings.MemberEditors_ModelPicker_2, models.ToArray(), model, value => { model = value; if (!BackgroundAgentChoices.Efforts(catalog, harness, value).Contains(effort)) effort = ""; Render(); });
            var effortOptions = new List<FormOption> { new("", efforts.Length == 0 ? AppStrings.SettingsPages_SummaryPageAsync_6 : AppStrings.SettingsPages_SummaryPageAsync_2) }; effortOptions.AddRange(efforts.Select(item => new FormOption(item, EffortText.Label(item))));
            if (effort.Length != 0 && effortOptions.All(item => item.Id != effort)) effortOptions.Add(new(effort, AppStrings.SettingsPages_SummaryPageAsync_4(effort)));
            var effortPicker = Picker(AppStrings.MemberEditors_ModelPicker_3, effortOptions.ToArray(), effort, value => { effort = value; Render(); });
            form.Children.Add(FormSection(null, new GroupCard(cli, modelPicker, effortPicker), AppStrings.SettingsPages_SummaryPageAsync_10));
            // Work summaries send every member's conversation to the chosen AI: the trial's terms stand beside the choice, saved or not. No confirm step.
            if (BackgroundAgentChoices.IsTrial(harness, model))
            {
                form.Children.Add(Text(BackgroundAgentChoices.TrialNote, 13, Orange, FontWeights.SemiBold, new Thickness(20, 10, 20, 0)));
                if (trialTerms is not null) form.Children.Add(Text(trialTerms, 13, Muted, null, new Thickness(20, 6, 20, 0)));
            }
            if (problem is not null) form.Children.Add(Text(problem, 13, Red, null, new Thickness(20, 10, 20, 0)));
            if (record.Selection is { } stored && stored != draft) form.Children.Add(Text(AppStrings.SettingsPages_SummaryPageAsync_11(BackgroundAgentRecord.Describe(stored)), 13, Muted, null, new Thickness(20, 10, 20, 0)));
            var save = MainButton(saving.Sending ? AppStrings.SettingsPages_ProfilePageAsync_13 : AppStrings.EditorForm_SaveLabel_1); save.IsEnabled = !saving.Sending && problem is null;
            save.Click += async (_, _) => await SaveAsync(draft); form.Children.Add(save);
            if (savedText is not null) form.Children.Add(Text(savedText, 13, Muted, null, new Thickness(20, 10, 20, 0)));
            if (errorText is not null)
            {
                form.Children.Add(Text(errorText, 13, Red, null, new Thickness(20, 12, 20, 0)));
                var reload = Capsule(AppStrings.OnePasswordView_OnePasswordView_6, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); reload.HorizontalAlignment = HorizontalAlignment.Left; reload.Margin = new Thickness(20, 8, 0, 0); reload.FontWeight = FontWeights.Normal; reload.IsEnabled = !loading.Sending;
                reload.Click += async (_, _) => await LoadAsync(); form.Children.Add(reload);
            }
        }
        async Task LoadAsync()
        {
            loading.Sending = true; Render();
            try
            {
                var current = await workspace.Planning.BackgroundAgentAsync(token) ?? throw new BellApiException(AppStrings.SettingsPages_SummaryPageAsync_15);
                catalog = (await workspace.Management.Api.GetAsync<ModelsResponse>("/api/models", token)).Models; token.ThrowIfCancellationRequested();
                // The sign-in's own terms text; without this answer the app's sentence still stands.
                try { trialTerms = (await new HarnessAuthenticationApi(workspace.Management.Api).ListAsync(token)).Harnesses.FirstOrDefault(row => row.Id == SeatControlApi.OpenCodeId)?.StartTerms; }
                catch (Exception) when (!token.IsCancellationRequested) { trialTerms = null; }
                record = current;
                // A retired stored choice starts the form empty so the user picks one of the four; nothing is saved until they do.
                if (current.Notice is not null) { harness = ""; model = ""; effort = ""; }
                else if (current.Selection is { } selection) { harness = selection.Harness; model = selection.Model; effort = selection.ReasoningEffort; }
                errorText = null;
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { errorText = UserError.Text(error); }
            loading.Sending = false; Render();
        }
        async Task SaveAsync(BackgroundAgentSelection draft)
        {
            if (saving.Sending || Busy) return;
            saving.Sending = true; Busy = true; errorText = null; savedText = null; Render();
            try { record = await workspace.Planning.SaveBackgroundAgentAsync(record, draft, Token); savedText = AppStrings.SettingsPages_SummaryPageAsync_16; backgroundAgent = record; RefreshRows(); }
            catch (OperationCanceledException) when (Token.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                errorText = ErrorText(error);
                // A conflict (another screen saved) or a 5xx (saved, apply unconfirmed): show the stored value, keep the draft.
                if (error is BellApiException { Status: { } status } && ((int)status == 409 || (int)status >= 500))
                    try { record = await workspace.Planning.BackgroundAgentAsync(Token) ?? record; } catch (Exception) { /* the save error above stays; the stored value could not be re-read */ }
            }
            finally { saving.Sending = false; Busy = false; }
            Render();
        }
        await LoadAsync();
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_Routing, token, "routing");
    }
    internal static Border Picker(string label, FormOption[] options, string selected, Action<string> changed)
    {
        var combo = new ComboBox { ItemsSource = options, DisplayMemberPath = nameof(FormOption.Label), SelectedValuePath = nameof(FormOption.Id), SelectedValue = selected, FontSize = 13, Padding = new Thickness(10, 5, 10, 5) };
        System.Windows.Automation.AutomationProperties.SetName(combo, label);
        combo.SelectionChanged += (_, _) => { if (combo.SelectedValue is string value && value != selected) changed(value); };
        return Row(new ChoiceRow(label, combo));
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
            // Read each time the page is shown: the editor saves without updating the kept list.
            var list = await workspace.Planning.FeaturesAsync(token);
            token.ThrowIfCancellationRequested();
            features = list; RefreshRows();
            var matched = ids.Select(id => list.FirstOrDefault(item => item.Id == id)).OfType<FeatureSetting>().ToArray();
            if (matched.Length == 0) return;
            var card = new StackPanel();
            if (heading is { Length: > 0 }) card.Children.Add(Text(heading, 13, Secondary, FontWeights.SemiBold));
            foreach (var feature in matched)
                card.Children.Add(FeatureRowItem(feature, feature.Id == OnePasswordItem.Id ? () => _ = OpenOnePasswordSubPageAsync(token) : feature.Id == RoutingSettings.FeatureId ? () => _ = OpenRoutingSubPageAsync(feature, token) : null));
            var holder = Card(card); holder.Margin = new Thickness(0, 14, 0, 0); page.Children.Add(holder);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { page.Children.Add(Banner(UserError.Text(error))); }
    }

    private RoutingSettingsView? routingView;
    private async Task OpenRoutingSubPageAsync(FeatureSetting feature, CancellationToken token)
    {
        var form = new StackPanel { Margin = new Thickness(20, 28, 20, 24), MaxWidth = 720 };
        ShowSubPage(AppStrings.SettingsPages_Heading_Routing, new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, Reopen);
        var view = routingView = new RoutingSettingsView(
            workspace, form, token,
            busy => Busy = busy,
            fallbackToLegacy: () => _ = OpenFeatureAsync(feature),
            item => { features = [.. (features ?? []).Where(other => other.Id != item.Id), item]; RefreshRows(); });
        EventHandler clear = (_, _) => view.ClearSecrets();
        Deactivated += clear;
        token.Register(() => { Deactivated -= clear; view.ClearSecrets(); });
        await view.Ready;
    }

    private async Task OpenOnePasswordSubPageAsync(CancellationToken token)
    {
        var form = new StackPanel { Margin = new Thickness(20, 28, 20, 24), MaxWidth = 720 };
        ShowSubPage("1Password", new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, Reopen);
        FeatureSetting? feature;
        try { features = await workspace.Planning.FeaturesAsync(token); feature = features.FirstOrDefault(item => item.Id == OnePasswordItem.Id); token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { form.Children.Add(Banner(AppStrings.SettingsPages_OnePasswordPageAsync_1(UserError.Text(error)))); return; }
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
        catch (Exception error) { card.Children.Remove(line); card.Children.Add(Text(UserError.Text(error), 13, Red, null, new Thickness(0, 10, 0, 0))); }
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
        var memGrid = new Grid(); memGrid.ColumnDefinitions.Add(new ColumnDefinition()); memGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var memTitles = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        memTitles.Children.Add(Text(SettingsPageInfo.Title(SettingsPage.Memory), 14, Ink)); memTitles.Children.Add(Text(SettingsPageInfo.Detail(SettingsPage.Memory), 12, Secondary, null, new Thickness(0, 2, 0, 0)));
        memGrid.Children.Add(memTitles);
        var memChevron = Glyph("\uE76C", 12, Secondary); memChevron.Margin = new Thickness(10, 0, 0, 0); Grid.SetColumn(memChevron, 1); memGrid.Children.Add(memChevron);
        var memHolder = Card(FillRow(memGrid, () => _ = SelectAsync(SettingsPage.Memory))); memHolder.Margin = new Thickness(0, 6, 0, 0); page.Children.Add(memHolder);
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_Diagnostics, token, "diagnostics");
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
        catch (Exception error) { form.Children.Add(Banner(AppStrings.SettingsPages_OnePasswordPageAsync_1(UserError.Text(error)))); return; }
        RefreshRows();
        if (feature is null) { form.Children.Add(Text(AppStrings.SettingsPages_OnePasswordPageAsync_2, 14, Secondary, null, new Thickness(0, 10, 0, 0))); return; }
        var view = onePassword = new OnePasswordView(workspace, feature, form, token, busy => Busy = busy, item => { features = [.. (features ?? []).Where(other => other.Id != item.Id), item]; RefreshRows(); });
        EventHandler clear = (_, _) => view.ClearToken(); Deactivated += clear; token.Register(() => Deactivated -= clear);
        await view.Ready;
    }
    // Render seam: opens the 1Password page in a named state ("checking" and "success" need a PATCH the mock never serves).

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
        catch (Exception error) { current = ConversationOpening.Rise; notice.Children.Add(Banner(AppStrings.SettingsPages_DisplayPage_1(UserError.Text(error)))); }
        var group = new GroupCard(Row(Text(AppStrings.SettingsPages_DisplayPage_2, 13)));
        var checks = new Dictionary<ConversationOpening, TextBlock>();
        foreach (var (option, label) in new[] { (ConversationOpening.Rise, AppStrings.SettingsEditors_DisplayChoiceText_2), (ConversationOpening.Fade, AppStrings.SettingsEditors_DisplayChoiceText_1) })
        {
            var line = new Grid { Background = Brushes.Transparent, Cursor = System.Windows.Input.Cursors.Hand, Focusable = true }; line.ColumnDefinitions.Add(new ColumnDefinition()); line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            line.Children.Add(Text(label, 13)); var check = Glyph("", 14, Violet); check.Visibility = option == current ? Visibility.Visible : Visibility.Hidden; Grid.SetColumn(check, 1); line.Children.Add(check); checks[option] = check;
            System.Windows.Automation.AutomationProperties.SetName(line, label);
            Action choose = () =>
            {
                notice.Children.Clear();
                try { store.Save(store.Load() with { ConversationOpening = option }); DisplayPreference.Current = option; foreach (var (key, mark) in checks) mark.Visibility = key == option ? Visibility.Visible : Visibility.Hidden; }
                catch (Exception error) { notice.Children.Add(Banner(AppStrings.SettingsPages_DisplayPage_5(UserError.Text(error)))); }
            };
            line.MouseLeftButtonUp += (_, _) => choose(); line.KeyDown += (_, e) => { if (e.Key is System.Windows.Input.Key.Enter or System.Windows.Input.Key.Space) { choose(); e.Handled = true; } };
            group.Add(Row(line));
        }
        page.Children.Add(FormSection(AppStrings.SettingsPages_DisplayPage_2, group, AppStrings.SettingsPages_DisplayPage_7));
        page.Children.Add(FormSection(AppStrings.AppLanguage_Section, new GroupCard(Row(LanguageRow(notice))))); page.Children.Add(notice);
        await AppendOwnerLanguageAsync(page, token);
        await AppendFeatureSectionAsync(page, AppStrings.SettingsPages_Heading_ThinkingDisplay, token, "thinkingDisplay");
    }

    // System (OS language) first, then every language by its own name. A choice changes the UI language at once: the windows are built again (App.ReplaceMain).
    private static ChoiceRow LanguageRow(StackPanel notice)
    {
        var options = new[] { new FormOption("", AppStrings.AppLanguage_System) }.Concat(AppLanguage.Choices.Select(choice => new FormOption(choice.Id, choice.Name))).ToArray();
        var combo = new ComboBox { ItemsSource = options, DisplayMemberPath = nameof(FormOption.Label), SelectedValuePath = nameof(FormOption.Id), SelectedValue = AppLanguage.Current, FontSize = 13, Padding = new Thickness(10, 5, 10, 5) };
        System.Windows.Automation.AutomationProperties.SetName(combo, AppStrings.AppLanguage_Section);
        combo.SelectionChanged += (_, _) =>
        {
            if (combo.SelectedValue is not string id || id == AppLanguage.Current) return;
            notice.Children.Clear();
            try { AppLanguage.Apply(id); Application.Current.Dispatcher.BeginInvoke(() => App.ReplaceMain?.Invoke()); }
            catch (Exception error) { notice.Children.Add(Banner(AppStrings.AppLanguage_SaveFailed(UserError.Text(error)))); combo.SelectedValue = AppLanguage.Current; }
        };
        return new ChoiceRow(AppStrings.AppLanguage_Section, combo);
    }

    // The language AIs write in (not the app's display language). Shown only when the server has the setting.
    private async Task AppendOwnerLanguageAsync(Panel page, CancellationToken token)
    {
        var api = workspace.Planning; var holder = new StackPanel(); page.Children.Add(holder);
        try
        {
            var stored = (await api.OwnerAsync(token)).Owner.Language; token.ThrowIfCancellationRequested();
            if (stored is null) return;
            var options = new[] { new FormOption("", CoreStrings.OwnerLanguage_Match) }.Concat(AppLanguage.Choices.Select(choice => new FormOption(choice.Id, choice.Name))).ToArray();
            var combo = new ComboBox { ItemsSource = options, DisplayMemberPath = nameof(FormOption.Label), SelectedValuePath = nameof(FormOption.Id), SelectedValue = stored, FontSize = 13, Padding = new Thickness(10, 5, 10, 5) };
            System.Windows.Automation.AutomationProperties.SetName(combo, CoreStrings.OwnerLanguage_Title);
            var notice = new StackPanel();
            combo.SelectionChanged += async (_, _) =>
            {
                if (combo.SelectedValue is not string id || id == stored) return;
                notice.Children.Clear(); combo.IsEnabled = false;
                try
                {
                    var (value, error) = await api.ChooseOwnerLanguageAsync(id, stored, Token);
                    stored = value; combo.SelectedValue = value;
                    if (error is not null) notice.Children.Add(Banner(ErrorText(error)));
                }
                catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
                finally { combo.IsEnabled = true; }
            };
            holder.Children.Add(FormSection(CoreStrings.OwnerLanguage_Title, new GroupCard(Row(new ChoiceRow(CoreStrings.OwnerLanguage_Title, combo))), CoreStrings.OwnerLanguage_Note)); holder.Children.Add(notice);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { holder.Children.Add(Banner(ErrorText(error))); }
    }

    // ---- 利用と課金 ----
    // a540: the account of this PC: Google sign-in, the QR a paying phone reads, the end of the paid period, 再確認, サインアウト. Nothing is sold here.
    private Task BillingPage()
    {
        var page = NewPage(SettingsPage.Billing);
        var account = new AccountView(AccountStore.Local, deleteAccount is null ? null : AskDeleteAccount); lifetime!.Token.Register(account.Dispose);
        var notice = new StackPanel(); var card = new StackPanel(); card.Children.Add(account);
        card.Children.Add(OpenLink(AppStrings.SettingsPages_BillingPage_1, LocalFormText.PrivacyUrl, message => { notice.Children.Clear(); notice.Children.Add(Banner(message)); }));
        card.Children.Add(OpenLink(AppStrings.Audit_Terms, LocalFormText.TermsUrl, message => { notice.Children.Clear(); notice.Children.Add(Banner(message)); }));
        card.Children.Add(Text(AppStrings.Audit_RenewalNote, 13, Secondary, null, new Thickness(0, 10, 0, 0)));
        card.Children.Add(Text(AppStrings.Audit_Operator, 13, Secondary, null, new Thickness(0, 10, 0, 0)));
        card.Children.Add(OpenLink(AppStrings.SettingsPages_BillingPage_2, LocalFormText.SupportUrl, message => { notice.Children.Clear(); notice.Children.Add(Banner(message)); }));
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
        // one-send.machine.json and stale-read.machine.json
        var loading = new OneSend { Sending = true }; var updating = new OneSend();
        var api = workspace.Planning; var current = control;   string? readError = null, actionNote = null;
        void Render()
        {
            area.Children.Clear(); var group = new GroupCard();
            if (current is { } now)
            {
                var toggle = Switch("#FF3B30"); toggle.IsChecked = now.Paused; toggle.IsEnabled = !updating.Sending; System.Windows.Automation.AutomationProperties.SetName(toggle, AppStrings.SettingsPages_StopPageAsync_1);
                var title = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
                var mark = new Grid { Width = 16, Height = 16 }; mark.Children.Add(new System.Windows.Shapes.Ellipse { Fill = Red }); mark.Children.Add(new Border { Width = 6, Height = 6, CornerRadius = new CornerRadius(1), Background = Brushes.White });
                title.Children.Add(mark); title.Children.Add(Text(AppStrings.SettingsPages_StopPageAsync_1, 13, Red, FontWeights.SemiBold, new Thickness(8, 0, 0, 0)));
                var line = new Grid(); line.ColumnDefinitions.Add(new ColumnDefinition()); line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); line.Children.Add(title); Grid.SetColumn(toggle, 1); line.Children.Add(toggle);
                toggle.Click += async (_, _) => await SetAsync(toggle.IsChecked == true);
                group.Add(Row(line)); group.Add(Row(Text(now.StatusText, 14, now.Alert ? Red : Secondary)));
                if (now.UnconfirmedText is { } members) group.Add(Row(Text(members, 14, Red)));
                if (now.CanRefresh) { var refresh = Capsule(AppStrings.GoalViews_Render_10, Brushes.Transparent, Violet, 8, 13, new Thickness(0, 4, 0, 4)); refresh.HorizontalAlignment = HorizontalAlignment.Left; refresh.IsEnabled = !loading.Sending && !updating.Sending; refresh.Click += async (_, _) => await ReadAsync(); group.Add(Row(refresh)); }
            }
            else if (!loading.Sending)
            {
                var failure = new StackPanel(); failure.Children.Add(Banner(AppStrings.SettingsPages_StopPageAsync_4));
                if (readError is not null) failure.Children.Add(Text(readError, 12, Secondary, null, new Thickness(0, 4, 0, 0)));
                group.Add(Row(failure));
                var again = Capsule(AppStrings.SettingsPages_StopPageAsync_5, Brushes.Transparent, Violet, 8, 13, new Thickness(0, 4, 0, 4)); again.HorizontalAlignment = HorizontalAlignment.Left; again.Click += async (_, _) => await ReadAsync(); group.Add(Row(again));
            }
            if (loading.Sending || updating.Sending) group.Add(Row(Text(AppStrings.FeatureEditor_InitializeAsync_1, 13, Secondary)));
            if (actionNote is not null) { var failure = new StackPanel(); failure.Children.Add(Banner(AppStrings.SettingsPages_StopPageAsync_7)); failure.Children.Add(Text(actionNote, 12, Secondary, null, new Thickness(0, 4, 0, 0))); group.Add(Row(failure)); }
            if (current is not null && readError is not null) group.Add(Row(Banner(AppStrings.SettingsPages_StopPageAsync_8(readError))));
            area.Children.Add(FormSection(null, group, AppStrings.SettingsPages_StopPageAsync_9));
        }
        async Task ReadAsync()
        {
            loading.Sending = true; readError = null; Render();
            try { current = (await api.AiControlAsync(token)).Control; token.ThrowIfCancellationRequested(); ShowControl(current); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { readError = UserError.Text(error); }
            loading.Sending = false; Render();
        }
        async Task SetAsync(bool paused)
        {
            if (updating.Sending || current is null || current.Paused == paused) { Render(); return; }
            updating.Sending = true; actionNote = null; Render();
            try { current = (await api.SetAiControlAsync(paused, token)).Control; ShowControl(current); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                // The PATCH is not resent; only the current value is read again.
                try { current = (await api.AiControlAsync(token)).Control; ShowControl(current); actionNote = AiControl.FailureNote((int?)(error as BellApiException)?.Status, current.State); }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
                catch (Exception) { actionNote = UserError.Text(error); }
            }
            updating.Sending = false; Render();
        }
        if (current is not null) { loading.Sending = false; Render(); }
        await ReadAsync();
    }
}
