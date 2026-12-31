using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.FormUi;

namespace BellTeam.Linux;

// Mac BotEditor's AI section: CLI, モデル (CLIの既定 / the catalog / その他 with a モデルID), エフォート, and the ファストモード switch with its reason.
public sealed class ModelPicker : Border
{
    private const string Custom = "__custom__";
    private readonly ModelSelection selection;
    private readonly FormGroup card = new();
    private readonly ComboBox harness, model, effort;
    private readonly TextBox custom;
    private readonly Border installRow, cliRow, modelRow, customRow, effortRow, loadingRow, reasonRow, configRow;
    private readonly Grid configLine = new() { ColumnDefinitions = new ColumnDefinitions("Auto,*") };
    private readonly CheckBox fast = Violetize(new CheckBox { Content = LinuxStrings.MemberEditors_fast_1, FontSize = 13, VerticalContentAlignment = VerticalAlignment.Center });
    private readonly CheckBox locked = Violetize(new CheckBox { Content = LinuxStrings.MemberEditors_locked_1, FontSize = 13, VerticalContentAlignment = VerticalAlignment.Center });
    private readonly TextBlock reason = Text("", 12, Red), installLine = Text("", 13, Orange);
    private Dictionary<string, HarnessCliInstall> installs = [];
    private bool updating, loading = true;
    private string? loadError;
    public event Action? Edited;
    internal CheckBox FastToggle => fast;
    internal CheckBox LockToggle => locked;
    internal TextBlock FastReason => reason;
    public ModelPicker(BotSettings initial)
    {
        selection = new(initial.Harness, initial.Model, initial.ReasoningEffort);
        savedHarness = initial.Harness;
        harness = Combo("CLI", HarnessOptions()); model = Combo(LinuxStrings.MemberEditors_ModelPicker_2, []); effort = Combo(LinuxStrings.MemberEditors_ModelPicker_3, []);
        var customField = Field(LinuxStrings.MemberEditors_ModelPicker_4, ""); custom = customField.Box;
        var spinner = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 }; spinner.Children.Add(new Spinner(Muted, 16)); spinner.Children.Add(Text(EditorText.LoadingModels, 13, Secondary));
        cliRow = Labeled("CLI", harness); modelRow = Labeled(LinuxStrings.MemberEditors_ModelPicker_2, model); customRow = Row(customField.Element); effortRow = Labeled(LinuxStrings.MemberEditors_ModelPicker_3, effort); loadingRow = Row(spinner);
        var fastRow = Row(fast); var noteRow = Row(Text(EditorText.FastModeNote, 12, Muted)); reasonRow = Row(reason); configRow = Row(configLine);
        // a318: the Owner's switch for the AI settings; absent on a BellTeam that predates configurationLocked.
        var lockRow = Row(locked); var lockNote = Row(Text(EditorText.LockNote, 12, Muted));
        // Older servers can still send a read-only member notice.
        if (initial.HarnessNotice is { } notice) card.Add(Row(Text(notice, 13, Orange)));
        installRow = Row(installLine);
        foreach (var row in new Control[] { loadingRow, cliRow, installRow, modelRow, customRow, effortRow, fastRow, noteRow, reasonRow, lockRow, lockNote, configRow }) card.Add(row);
        card.SetVisible(configRow, false); card.SetVisible(installRow, false); card.SetVisible(lockRow, initial.ConfigurationLocked is not null); card.SetVisible(lockNote, initial.ConfigurationLocked is not null);
        locked.IsChecked = initial.ConfigurationLocked == true; AutomationProperties.SetName(locked, LinuxStrings.MemberEditors_ModelPicker_7);
        locked.IsCheckedChanged += (_, _) => Edited?.Invoke();
        Child = card; CornerRadius = new CornerRadius(10); Background = Brushes.White;
        fast.IsChecked = initial.FastMode; AutomationProperties.SetName(fast, LinuxStrings.MemberEditors_fast_1);
        fast.IsCheckedChanged += (_, _) => { RenderFast(); Edited?.Invoke(); };
        harness.SelectionChanged += (_, _) => { if (updating || harness.SelectedId() is not { } id) return; selection.SelectHarness(id); Render(); Edited?.Invoke(); };
        model.SelectionChanged += (_, _) =>
        {
            if (updating || model.SelectedId() is not { } id) return;
            selection.SelectModel(id == Custom ? custom.Text ?? "" : id); RenderEffort(); ShowRows(); Edited?.Invoke();
        };
        custom.TextChanged += (_, _) => { if (updating || !CustomSelected) return; selection.SelectModel(custom.Text ?? ""); RenderEffort(); Edited?.Invoke(); };
        effort.SelectionChanged += (_, _) => { if (updating || effort.SelectedId() is not { } id) return; selection.Effort = id; Edited?.Invoke(); };
        Render();
    }
    // gemini-web and opencode are developer-only: the server lists them in /api/models only when it allows them, so the picker offers each only then (or while the seat already uses it).
    private static readonly (string Id, string Label)[] ListedOnly = [("gemini-web", "Gemini Web"), ("opencode", "OpenCode")];
    private readonly string savedHarness;
    private List<FormOption> HarnessOptions()
    {
        var options = SeatControlApi.AllHarnesses.Select(h => new FormOption(h.Id, h.Label)).ToList();
        options.AddRange(ListedOnly.Where(h => selection.Catalog.ContainsKey(h.Id) || savedHarness == h.Id).Select(h => new FormOption(h.Id, h.Label)));
        if (!options.Any(option => option.Id == savedHarness)) options.Add(new(savedHarness, LinuxStrings.MemberEditors_ModelPicker_1(savedHarness)));
        return options;
    }
    internal void ApplyCatalog(Dictionary<string, HarnessModels> catalog) { selection.SetCatalog(catalog); Render(); }
    private bool CustomSelected => model.SelectedId() == Custom;
    private static ComboBox Combo(string label, IEnumerable<FormOption> options) => Popup(label, options, null);
    public async Task LoadAsync(ManagementApi api, CancellationToken token)
    {
        try { ApplyCatalog((await api.Api.GetAsync<ModelsResponse>("/api/models", token)).Models); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception exception) { loadError = exception.Message; }
        // a451: the server's own words for an AI that is not installed; a failed read shows nothing here (the client never judges), the AI page says why.
        try { installs = (await new HarnessAuthenticationApi(api.Api).ListAsync(token)).Harnesses.Where(item => item.Install is not null).ToDictionary(item => item.Id, item => item.Install!); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception) { installs = []; }
        loading = false; Render();
    }
    internal string InstallText => installLine.Text ?? "";
    private void ShowInstall()
    {
        var shown = installs.GetValueOrDefault(selection.Harness) is { CannotRun: true } install ? install : null;
        installLine.Text = shown?.Message ?? ""; card.SetVisible(installRow, !loading && shown is not null);
    }
    private void ShowRows()
    {
        ShowInstall();
        card.SetVisible(loadingRow, loading);
        foreach (var row in new[] { cliRow, modelRow, effortRow }) card.SetVisible(row, !loading);
        card.SetVisible(customRow, !loading && CustomSelected);
    }
    private void Render()
    {
        updating = true;
        harness.SetOptions(HarnessOptions()); harness.SelectId(selection.Harness);
        var catalog = selection.Catalog.GetValueOrDefault(selection.Harness);
        var options = new List<FormOption> { new("", LinuxStrings.MemberEditors_Render_1) };
        options.AddRange((catalog?.Models ?? []).Select(choice => new FormOption(choice.Id, choice.Label))); options.Add(new(Custom, LinuxStrings.MemberEditors_Render_2));
        model.SetOptions(options);
        var known = options.Any(option => option.Id == selection.Model);
        model.SelectId(known ? selection.Model : Custom);
        custom.Text = known ? "" : selection.Model;
        // Mac .disabled(catalog[harness]?.error != nil): a catalog that reported an error cannot be chosen from.
        model.IsEnabled = effort.IsEnabled = catalog?.Error is null;
        updating = false; ShowRows(); RenderEffort();
    }
    private void RenderEffort()
    {
        updating = true;
        var choices = new List<FormOption> { new("", LinuxStrings.MemberEditors_Render_1) };
        choices.AddRange(selection.Efforts.Where(value => value.Length != 0).Select(value => new FormOption(value, EffortText.Label(value))));
        if (selection.Effort.Length != 0 && !choices.Any(choice => choice.Id == selection.Effort)) choices.Add(new(selection.Effort, LinuxStrings.MemberEditors_ModelPicker_1(selection.Effort)));
        effort.SetOptions(choices); effort.SelectId(selection.Effort); updating = false;
        RenderFast();
    }
    // Mac fastModeUnavailableReason, in the Mac order: still loading, no catalog, an empty モデルID, then what the catalog says.
    private string? FastReasonText()
    {
        if (loading) return EditorText.FastLoading;
        if (!selection.Catalog.ContainsKey(selection.Harness)) return loadError ?? LinuxStrings.MemberEditors_FastReasonText_1;
        if (CustomSelected && string.IsNullOrWhiteSpace(custom.Text)) return EditorText.FastCustomEmpty;
        // The server's words for an AI that is not installed are Japanese only; the client's own line stands in.
        if (NotInstalled) return LinuxStrings.MemberEditors_FastReasonText_1;
        return selection.FastUnavailableReason;
    }
    private bool NotInstalled => selection.Catalog.GetValueOrDefault(selection.Harness)?.Error?.Code == "HARNESS_NOT_INSTALLED";
    private void RenderFast()
    {
        var text = FastReasonText();
        fast.IsEnabled = fast.IsChecked == true || text is null;
        // The install line above already says why; the box stays off without repeating it.
        if (NotInstalled && !loading && !string.IsNullOrEmpty(installLine.Text)) text = null;
        reason.Text = text ?? ""; reason.IsVisible = text is not null; card.SetVisible(reasonRow, text is not null);
    }
    public void SetSavedFastMode(bool value) => fast.IsChecked = value;
    public void SetSavedLocked(bool? value) { if (value is not null) locked.IsChecked = value; }
    // The last line of the AI section of an existing member (Web renderBotConfigurationStatus, Mac BotEditor), read from the live roster entry.
    // A new member passes null and gets no line. The icon marks the three recorded states.
    public void ShowConfiguration(Bot? bot)
    {
        configLine.Children.Clear();
        var text = ConfigurationApplication.Line(bot);
        card.SetVisible(configRow, text is not null);
        if (text is null) return;
        var state = ConfigurationApplication.Marked(bot);
        var color = state switch { "failed" => Red, "accepted" => Green, _ => Muted };
        if (state is not null)
        {
            var icon = Icons.Draw(state switch { "pending" => InspectorIcons.Clock, "accepted" => InspectorIcons.CheckCircle, _ => InspectorIcons.FailedCircle }, 13, color, thickness: 1.8); icon.VerticalAlignment = VerticalAlignment.Top; icon.Margin = new Thickness(0, 1, 6, 0);
            configLine.Children.Add(icon);
        }
        var line = Text(text, 12, color); Grid.SetColumn(line, 1); configLine.Children.Add(line);
    }
    public BotSettings Apply(BotSettings settings)
    {
        if (CustomSelected && string.IsNullOrWhiteSpace(custom.Text)) throw new ArgumentException(EditorText.FastCustomEmpty);
        return settings with { Harness = selection.Harness, Model = selection.Model, ReasoningEffort = selection.Effort, FastMode = fast.IsChecked == true, ConfigurationLocked = settings.ConfigurationLocked is null ? null : locked.IsChecked == true };
    }
}

// Mac BotEditor: メンバー, 画像 (new member only), AI, プロフィール, and 削除 (edit only), with the save-result lines at the end.
public sealed class MemberEditorView : EditorFormView
{
    private enum Outcome { Saved, Confirmed, Different, Unconfirmed }
    private readonly LinuxWorkspace workspace;
    private readonly string? id;
    private BotSettings original = new() { Name = "", Harness = "codex" };
    private Dictionary<string, object?> submitted = [];
    private Outcome? outcome;
    private BotSettings? submittedSettings;
    private Exception? outcomeError;
    private string? errorText;
    private bool deletionUnconfirmed;
    private TextBox name = null!, position = null!, profile = null!, personality = null!, speech = null!, role = null!;
    private ComboBox color = null!;
    private ComboBox? jobTitle;
    private string defaultTitleId = "";
    private readonly StackPanel jobTitleHost = new();
    private ModelPicker models = null!;
    private AvatarPicker? avatar;
    private BotImageFields? small, large;
    private readonly FormGroup imageCard = new();
    private readonly StackPanel notices = new(), deleteHost = new();
    private readonly List<Control> lockable = [];
    private bool canEditImages;
    private MemberTerminalSection terminal = null!;
    private readonly Action manageTerminals;
    public Task ModelLoad { get; private set; } = Task.CompletedTask;
    // The large preview in the 画像 section has been decoded (the render waits for it).
    public Task ImagesReady { get; private set; } = Task.CompletedTask;
    public MemberEditorView(LinuxWorkspace workspace, string? id, Action? manageTerminals = null) : base(workspace)
    {
        this.workspace = workspace; this.id = id; this.manageTerminals = manageTerminals ?? (() => { });
        workspace.RosterChanged += RosterChanged;
    }
    public override void Dispose() { workspace.JobTitlesChanged -= JobTitlesNotice; workspace.RosterChanged -= RosterChanged; terminal?.Dispose(); base.Dispose(); }
    internal MemberTerminalSection Terminal => terminal;
    private bool DeletionPending => id is not null && workspace.BotDeletionPending(id);
    private bool Locked => DeletionPending || deletionUnconfirmed;
    private bool HasSavedResult => outcome is Outcome.Saved or Outcome.Confirmed;
    protected override bool SaveBlocked => Locked;
    public override string CloseLabel => HasSavedResult || Locked ? LinuxStrings.ApprovalsViews_NotUsable_1 : LinuxStrings.EditorForm_CloseLabel_2;
    internal string NameText => name.Text ?? "";
    internal string? ErrorText => errorText;

    public async Task InitializeAsync()
    {
        var loading = Text(LinuxStrings.FeatureEditor_InitializeAsync_1, 13, Secondary, FontWeight.Normal, new Thickness(20, 16, 0, 0)); Form.Children.Add(loading);
        try
        {
            var api = workspace.Management;
            if (id is not null) original = (await api.GetBotAsync(id, Token)).Bot;
            Token.ThrowIfCancellationRequested();
            Form.Children.Remove(loading); Build(api); Ready = true; Notify();
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception error) { loading.Text = error.Message; loading.Foreground = Red; }
    }

    private void JobTitlesNotice() => Avalonia.Threading.Dispatcher.UIThread.Post(() => _ = LoadJobTitlesAsync(workspace.Management));
    private async Task LoadJobTitlesAsync(ManagementApi api)
    {
        try
        {
            var titles = (await JobTitles.ListAsync(api.Api, Token)).Titles; Token.ThrowIfCancellationRequested();
            var options = new List<FormOption> { new("", LinuxStrings.JobTitles_None) }; options.AddRange(titles.Select(title => new FormOption(title.Id, title.Name)));
            // A change notice reads again: the choice the Owner already made stays; one whose title was deleted falls back to none.
            // A new member starts as 一般 (fixed requirement 4; the master's "general"); an existing one keeps what the Owner already chose.
            defaultTitleId = titles.FirstOrDefault(title => title.Id == "general" || title.Name == "一般")?.Id ?? "";
            var chosen = jobTitle?.SelectedId() ?? (id is null ? defaultTitleId : original.JobTitleId ?? "");
            jobTitle = Popup(LinuxStrings.MemberEditors_Build_2, options, options.Any(option => option.Id == chosen) ? chosen : "");
            jobTitle.SelectionChanged += (_, _) => Edited();
            jobTitleHost.Children.Clear(); jobTitleHost.Children.Add(Labeled(LinuxStrings.MemberEditors_Build_2, jobTitle));
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        // A create screen on a server without job titles just shows no picker; an edit screen reports the failed read.
        catch (Exception error) when (id is null) { _ = error; }
        catch (Exception error) { errorText = JobTitleText.Error(error); RenderNotices(); }
    }

    private void Build(ManagementApi api)
    {
        var edited = new Action(Edited);
        // メンバー
        var member = new FormGroup();
        var nameField = Field(LinuxStrings.MemberEditors_Build_1, original.Name); name = nameField.Box; var positionField = Field(LinuxStrings.MemberEditors_Assignment, original.Position); position = positionField.Box;
        color = Popup(LinuxStrings.MemberEditors_Build_3, [new("violet", LinuxStrings.MemberEditors_Build_4), new("rose", LinuxStrings.MemberEditors_Build_5), new("indigo", LinuxStrings.MemberEditors_Build_6)], original.Color);
        if (id is null)
        {
            avatar = new AvatarPicker("", name: "", color: original.Color, changeLabel: LinuxStrings.MemberEditors_Build_7, keepSelection: true) { HorizontalAlignment = HorizontalAlignment.Center };
            avatar.Chosen += chosen => { small = chosen.Selection is { } selection ? BotImageFields.From(AvatarVariant.Small, selection) : small; Edited(); RenderImages(); };
            member.Add(Row(avatar, 0));
        }
        member.Add(Row(nameField.Element)); member.Add(Row(positionField.Element));
        // A job title is changed with PUT /api/bots/:id/job-title, never in the profile save; shown only for a saved member on a server that has them.
        if (id is null || original.JobTitleId is not null) { member.Add(jobTitleHost); InitialLoads.Add(LoadJobTitlesAsync(api)); workspace.JobTitlesChanged += JobTitlesNotice; }
        member.Add(Labeled(LinuxStrings.MemberEditors_Build_3, color));
        name.TextChanged += (_, _) => { avatar?.SetIdentity(name.Text ?? "", color.SelectedId() ?? "violet"); Edited(); }; position.TextChanged += (_, _) => Edited();
        color.SelectionChanged += (_, _) => { avatar?.SetIdentity(name.Text ?? "", color.SelectedId() ?? "violet"); Edited(); };
        Form.Children.Add(Section(LinuxStrings.MemberEditors_Build_9, member));
        if (avatar is not null) InitialLoads.Add(avatar.LoadAsync());
        // 画像 (a new member only: an existing member's images are changed from the inspector)
        if (id is null) { canEditImages = workspace.Bots.Any(bot => bot.AvatarLargeVersion is not null); if (avatar is not null) avatar.IsEnabled = canEditImages; RenderImages(); Form.Children.Add(Section(LinuxStrings.AvatarEditor_Images_1, imageCard)); }
        // AI
        models = new ModelPicker(original); models.Edited += edited; ModelLoad = models.LoadAsync(api, Token); InitialLoads.Add(ModelLoad); ShowConfiguration();
        Form.Children.Add(Section("AI", models));
        terminal = new MemberTerminalSection(workspace.Terminals, id is null || original.TerminalId is not null, original.TerminalId ?? "", edited, manageTerminals);
        Form.Children.Add(Section(LinuxStrings.SettingsUi_Title_3, terminal.Card)); InitialLoads.Add(workspace.Terminals.RefreshAsync(Token));
        // プロフィール
        var profileCard = new FormGroup();
        var rows = new[] { Paragraph(LinuxStrings.MemberEditors_Build_12, original.ProfileText), Paragraph(LinuxStrings.MemberEditors_Build_13, original.Personality), Paragraph(LinuxStrings.MemberEditors_Build_14, original.SpeechStyle), Paragraph(LinuxStrings.MemberEditors_Build_15, original.Role) };
        foreach (var row in rows) { profileCard.Add(row.Row); row.Box.TextChanged += (_, _) => Edited(); }
        (profile, personality, speech, role) = (rows[0].Box, rows[1].Box, rows[2].Box, rows[3].Box);
        Form.Children.Add(Section(LinuxStrings.MemberEditors_Build_16, profileCard));
        Form.Children.Add(deleteHost); Form.Children.Add(notices);
        RenderDelete(); RenderNotices(); Lock();
    }
    private StackPanel Section(string header, Control group, string? footer = null) { var section = FormSection(header, group, footer); lockable.Add(section); return section; }

    // Mac .disabled(deletionPending || deletionResultUnconfirmed) on the メンバー, 画像, AI and プロフィール sections.
    private void Lock() { foreach (var section in lockable) section.IsEnabled = !Locked; Notify(); }
    // Mac onChange(of: settings): editing again drops the old save result and its 保存結果を確認 line.
    private void Edited() { if (outcome is null) return; outcome = null; submitted = []; RenderNotices(); Notify(); }
    private void RosterChanged()
    {
        if (id is null || IsClosing) return;
        if (!workspace.HasBot(id)) { Close(); return; }
        RenderDelete(); Lock(); ShowConfiguration();
    }
    // From the live roster entry, not the one the editor opened with: a save and the "bots" re-read rewrite the line (Mac reads store.bots). A new member has none.
    private void ShowConfiguration() { if (id is not null && models is not null) models.ShowConfiguration(workspace.Bots.FirstOrDefault(bot => bot.Id == id)); }

    // ---- 画像 ----
    private void RenderImages()
    {
        imageCard.Clear();
        if (!canEditImages) imageCard.Add(Row(Text(EditorText.ImagesNeedServerUpdate, 13, Secondary)));
        var smallRender = small?.Render ?? "";
        imageCard.Add(Row(LinkButton(LinuxStrings.MemberEditors_RenderImages_1, () => _ = ReopenAsync(AvatarVariant.Small), smallRender.Length != 0 && canEditImages)));
        if (smallRender.Length != 0 && (small?.Source ?? "").Length == 0) imageCard.Add(Row(Text(EditorText.SmallNoSource, 13, Secondary)));
        var largeRender = large?.Render ?? "";
        var content = new StackPanel(); var preview = new Border { Width = 160, Height = 160, CornerRadius = new CornerRadius(14), HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 0, 0, 8), IsVisible = false, ClipToBounds = true };
        content.Children.Add(preview); content.Children.Add(Text(LinuxStrings.MemberEditors_RenderImages_2, 13, Violet));
        var pick = new Button { Classes = { "plain" }, Content = content, Padding = default, Background = Brushes.Transparent, HorizontalAlignment = HorizontalAlignment.Left, IsEnabled = canEditImages };
        pick.Click += async (_, _) => await PickLargeAsync();
        AutomationProperties.SetName(pick, LinuxStrings.MemberEditors_RenderImages_2);
        imageCard.Add(Row(pick));
        ImagesReady = ShowLargePreviewAsync(preview, largeRender.Length != 0 ? largeRender : smallRender);
        imageCard.Add(Row(LinkButton(LinuxStrings.MemberEditors_RenderImages_4, () => _ = ReopenAsync(AvatarVariant.Large), largeRender.Length != 0 && canEditImages)));
        if (largeRender.Length != 0)
        {
            if ((large?.Source ?? "").Length == 0) imageCard.Add(Row(Text(EditorText.LargeNoSource, 13, Secondary)));
            imageCard.Add(Row(LinkButton(LinuxStrings.MemberEditors_RenderImages_5, () => { large = BotImageFields.Cleared(AvatarVariant.Large); Edited(); RenderImages(); }, canEditImages)));
        }
    }
    // Mac AvatarPortraitCache.image(for:): the picture shown above 大画像を変更 is the large image, or the small one standing in for it.
    private static async Task ShowLargePreviewAsync(Border preview, string dataUrl)
    {
        if (dataUrl.Length == 0) return;
        try { var bitmap = await AvatarHost.DecodeAsync(dataUrl); preview.Background = new ImageBrush(bitmap) { Stretch = Stretch.UniformToFill }; preview.IsVisible = true; }
        catch (Exception) { /* the picture is a courtesy; the buttons below still work */ }
    }
    private async Task PickLargeAsync()
    {
        var host = AvatarHost.Of(this);
        var path = await AvatarHost.PickImageAsync(host?.OwnerWindow, LinuxStrings.MemberEditors_PickLargeAsync_1);
        if (path is null) return;
        try
        {
            var loaded = await AvaloniaImageCodec.Instance.ReadImageAsync(path);
            var chosen = await (host ?? throw new InvalidOperationException(LinuxStrings.AvatarEditor_ChooseAsync_2)).CropAsync(loaded.Preview, AvatarVariant.Large, null, true);
            if (chosen?.Selection is not { } selection) return;
            large = BotImageFields.From(AvatarVariant.Large, selection); Edited(); RenderImages();
        }
        catch (Exception) { errorText = EditorText.ImageUnreadable; RenderNotices(); }
    }
    // Mac reopenCrop: the kept source when there is one (with its crop), otherwise the rendered image itself.
    private async Task ReopenAsync(AvatarVariant variant)
    {
        var fields = variant == AvatarVariant.Small ? small : large;
        var source = fields?.Source ?? ""; var render = fields?.Render ?? "";
        try
        {
            var image = await AvatarHost.DecodeAsync(source.Length == 0 ? render : source);
            var chosen = await (AvatarHost.Of(this) ?? throw new InvalidOperationException(LinuxStrings.AvatarEditor_ChooseAsync_2)).CropAsync(image, variant, source.Length == 0 ? null : fields!.Crop, true);
            if (chosen?.Selection is not { } selection) return;
            if (variant == AvatarVariant.Small) { small = BotImageFields.From(variant, selection); if (avatar is not null) await avatar.ShowAsync(selection.Render, selection); }
            else large = BotImageFields.From(variant, selection);
            Edited(); RenderImages();
        }
        catch (Exception) { errorText = EditorText.ImageUnreadable; RenderNotices(); }
    }

    // ---- 削除 ----
    private void RenderDelete()
    {
        deleteHost.Children.Clear();
        if (id is null) return;
        var group = new FormGroup();
        if (Locked)
        {
            group.Add(Row(Text(DeletionPending ? EditorText.DeletePending : EditorText.DeleteUnconfirmed, 12, Muted)));
            group.Add(Row(LinkButton(LinuxStrings.MemberEditors_RenderDelete_1, () => _ = ConfirmDeletionAsync())));
        }
        else group.Add(Row(LinkButton(LinuxStrings.MemberEditors_RenderDelete_2, AskDelete, destructive: true)));
        deleteHost.Children.Add(FormSection(null, group, EditorText.MemberDeleteFooter));
    }
    internal void AskDelete()
    {
        if (id is null || Locked) return;
        var shown = workspace.Conversations.FirstOrDefault(entry => entry.Target == new ChatTarget(id, false))?.Name ?? original.Name;
        ShowAlert(EditorText.MemberDeleteTitle(shown), EditorText.MemberDeleteMessage, new AlertChoice(LinuxStrings.MemberEditors_AskDelete_1, () => _ = DeleteAsync(), Destructive: true), new AlertChoice(LinuxStrings.EditorForm_CloseLabel_2, Bold: true));
    }
    // One DELETE, never repeated by this editor. An answer that cannot be told apart from "not sent" leaves the 削除結果を確認 exit.
    internal Task DeleteAsync() => RunAsync(async () =>
    {
        if (id is null || Locked) return;
        errorText = null; outcome = null; submitted = [];
        try { await workspace.RequestBotDeletionAsync(id); }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { deletionUnconfirmed = BellApiException.IsResultUnconfirmed(error); errorText = EditorText.Failure(error); }
        RenderDelete(); RenderNotices(); Lock();
    });
    internal Task ConfirmDeletionAsync() => RunAsync(async () =>
    {
        if (id is null) return;
        errorText = null;
        try { if (await workspace.ConfirmBotDeletionAsync(id)) { Close(); return; } errorText = EditorText.DeleteStillListed; }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { errorText = EditorText.DeleteReadFailed(error); }
        RenderDelete(); RenderNotices(); Lock();
    });

    // ---- 保存 ----
    public override async Task SaveAsync()
    {
        if (!CanSave) return;
        await RunAsync(async () =>
        {
            var api = workspace.Management;
            errorText = null; outcome = null; outcomeError = null; submitted = []; RenderNotices();
            if (string.IsNullOrWhiteSpace(name.Text)) { errorText = EditorText.NameRequired; RenderNotices(); return; }
            var chosenTitle = jobTitle?.SelectedId();
            var titleChanged = id is not null && chosenTitle is not null && chosenTitle != (original.JobTitleId ?? "");
            if (titleChanged)
            {
                try { await JobTitles.AssignAsync(api.Api, id!, chosenTitle!, Token); original = original with { JobTitleId = chosenTitle }; }
                catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
                catch (Exception error) { errorText = JobTitleText.Error(error); RenderNotices(); return; }
            }
            BotSettings edited;
            try { edited = models.Apply(original with { Name = name.Text, Position = position.Text ?? "", ProfileText = profile.Text ?? "", Personality = personality.Text ?? "", SpeechStyle = speech.Text ?? "", Role = role.Text ?? "", Color = color.SelectedId() ?? original.Color }); }
            catch (ArgumentException invalid) { errorText = invalid.Message; RenderNotices(); return; }
            if (terminal.BindingAvailable) edited = edited with { TerminalId = terminal.TerminalId, ProjectRoot = null };
            if (id is null) { await CreateAsync(api, edited); return; }
            submitted = edited.ChangesFrom(original); submittedSettings = edited;
            if (submitted.Count == 0) { if (titleChanged) await workspace.RefreshManagementAsync(); Close(); return; }
            BotSettingsResponse saved;
            try { saved = await api.SaveBotAsync(id, submitted, Token); }
            catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
            // No answer, or a server error: it may have saved. Read it back (never send again); the read decides what the owner is told.
            catch (Exception error) when (BellApiException.IsResultUnconfirmed(error)) { await ReadBackAsync(api, edited); RenderNotices(); Notify(); return; }
            catch (Exception error) { errorText = SaveRefusal(error) ?? error.Message; RenderNotices(); return; }
            models.SetSavedFastMode(saved.Bot.FastMode); models.SetSavedLocked(saved.Bot.ConfigurationLocked); original = edited with { FastMode = saved.Bot.FastMode, ConfigurationLocked = saved.Bot.ConfigurationLocked ?? edited.ConfigurationLocked };
            await workspace.RefreshManagementAsync();
            if (saved.Applying) { outcome = Outcome.Saved; RenderNotices(); Notify(); return; }
            Close();
        });
    }
    private string? SaveRefusal(Exception error) =>
        TerminalErrorText.Code(error) is { } code ? TerminalErrorText.Member(code, terminal.Os) : null;

    private async Task CreateAsync(ManagementApi api, BotSettings edited)
    {
        BotSettingsResponse created;
        try { created = await api.CreateBotAsync(edited, new[] { small, large }.OfType<BotImageFields>().ToArray(), Token); }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { errorText = SaveRefusal(error) ?? EditorText.Failure(error); RenderNotices(); return; }
        // The server gives a new member 一般; only another choice (or なし) is a second write, in the same save.
        if (jobTitle?.SelectedId() is { } pick && pick != defaultTitleId && created.Bot.Id is { Length: > 0 } createdId)
        {
            try { await JobTitles.AssignAsync(api.Api, createdId, pick, Token); }
            catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
            catch (Exception error) { workspace.ReportActionError(JobTitleText.Error(error)); }
        }
        await workspace.RefreshManagementAsync(); Close();
    }
    // A GET only: compares what the server holds with what was submitted. A failed read is "unconfirmed", never a reason to send again.
    private async Task ReadBackAsync(ManagementApi api, BotSettings edited)
    {
        try
        {
            if (await api.ConfirmBotAsync(id!, submitted, Token)) { outcome = Outcome.Confirmed; original = edited; await workspace.RefreshManagementAsync(); }
            else outcome = Outcome.Different;
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { outcome = Outcome.Unconfirmed; outcomeError = error; }
    }
    internal Task ConfirmSaveAsync() => RunAsync(async () =>
    {
        if (id is null || submitted.Count == 0 || submittedSettings is null) return;
        errorText = null; await ReadBackAsync(workspace.Management, submittedSettings);
        RenderNotices(); Notify();
    });

    private void RenderNotices()
    {
        notices.Children.Clear();
        var group = new FormGroup(); var mint = BellTheme.MintText;
        switch (outcome)
        {
            case Outcome.Saved: group.Add(Row(Text(EditorText.Applying, 12, mint))); break;
            case Outcome.Confirmed: group.Add(Row(Text(EditorText.SaveConfirmed, 12, mint))); break;
            case Outcome.Different: group.Add(Row(Text(EditorText.SaveDifferent, 12, Red))); group.Add(Row(LinkButton(LinuxStrings.AvatarActions_Rebuild_4, () => _ = ConfirmSaveAsync()))); break;
            case Outcome.Unconfirmed: group.Add(Row(Text(EditorText.SaveUnconfirmed(outcomeError ?? new BellApiException("")), 12, Red))); group.Add(Row(LinkButton(LinuxStrings.AvatarActions_Rebuild_4, () => _ = ConfirmSaveAsync()))); break;
        }
        if (errorText is not null) group.Add(Row(Text(errorText, 12, Red)));
        if (group.Count == 0) return;
        var holder = new StackPanel { Margin = new Thickness(0, 14, 0, 0) }; holder.Children.Add(group); notices.Children.Add(holder);
    }

    internal void ChooseTerminalForRender(string nameText, string terminalId) { name.Text = nameText; terminal.Picker.SelectId(terminalId); }
}

// Mac RoomEditor: ルーム (photo, name, shared work), メンバー, デフォルト送信先, and 削除 for an existing room. Failures open the 操作を完了できませんでした alert.
public sealed class RoomEditorView : EditorFormView
{
    private readonly LinuxWorkspace workspace;
    private readonly string? id;
    private RoomSettings original = new("", "", [], "");
    private readonly HashSet<string> members = [];
    private string defaultBot = "";
    private TextBox name = null!, purpose = null!;
    private AvatarPicker avatar = null!;
    private ComboBox defaultPicker = null!;
    private readonly List<(Bot Bot, CheckBox Choice)> toggles = [];
    private bool updating;
    public RoomEditorView(LinuxWorkspace workspace, string? id) : base(workspace) { this.workspace = workspace; this.id = id; }
    internal ComboBox DefaultBotPicker => defaultPicker;
    internal IReadOnlyList<(Bot Bot, CheckBox Choice)> Members => toggles;
    public async Task InitializeAsync()
    {
        var loading = Text(LinuxStrings.FeatureEditor_InitializeAsync_1, 13, Secondary, FontWeight.Normal, new Thickness(20, 16, 0, 0)); Form.Children.Add(loading);
        try
        {
            var api = workspace.Management;
            if (id is not null) original = RoomSettings.From((await api.Api.GetAsync<RoomResponse>(new ChatTarget(id, true).Path, Token)).Room);
            Token.ThrowIfCancellationRequested();
            Form.Children.Remove(loading); Build(); Ready = true; Notify();
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception error) { loading.Text = error.Message; loading.Foreground = Red; }
    }
    private void Build()
    {
        members.UnionWith(original.MemberIds); defaultBot = original.DefaultBotId ?? "";
        avatar = new AvatarPicker(original.Avatar, name: original.Name, isRoom: true) { HorizontalAlignment = HorizontalAlignment.Center }; InitialLoads.Add(avatar.LoadAsync());
        var nameField = Field(LinuxStrings.MemberEditors_Build_17, original.Name); name = nameField.Box; var purposeField = Field(LinuxStrings.MemberEditors_Build_18, original.Purpose, multiline: true, minHeight: 48); purpose = purposeField.Box; purpose.MaxHeight = 150;
        Form.Children.Add(FormSection(LinuxStrings.MemberEditors_Build_19, new FormGroup(Row(avatar, 0), Row(nameField.Element), Row(purposeField.Element))));
        var group = new FormGroup();
        foreach (var bot in workspace.Bots)
        {
            var choice = Violetize(new CheckBox { Content = bot.DisplayName, IsChecked = members.Contains(bot.Id), FontSize = 13, VerticalContentAlignment = VerticalAlignment.Center });
            choice.IsCheckedChanged += (_, _) => Toggled(bot.Id, choice.IsChecked == true);
            toggles.Add((bot, choice)); group.Add(Row(choice));
        }
        Form.Children.Add(FormSection(LinuxStrings.MemberEditors_Build_9, group));
        defaultPicker = Popup(LinuxStrings.MemberEditors_Build_DefaultBot, [], defaultBot); defaultPicker.MinWidth = 180;
        defaultPicker.SelectionChanged += (_, _) => { if (!updating && defaultPicker.SelectedId() is { } value) defaultBot = value; };
        Form.Children.Add(FormSection(LinuxStrings.MemberEditors_Build_DefaultBot, new FormGroup(Labeled(LinuxStrings.MemberEditors_Build_DefaultBot, defaultPicker)))); ShowDefaultRecipients();
        if (id is not null) Form.Children.Add(FormSection(null, new FormGroup(Row(LinkButton(LinuxStrings.MemberEditors_Build_24, AskDelete, destructive: true))), EditorText.RoomDeleteFooter));
    }
    // Unchecking the default recipient clears the choice; the list offers only the members checked now.
    private void Toggled(string botId, bool on)
    {
        if (on) members.Add(botId); else { members.Remove(botId); if (defaultBot == botId) defaultBot = ""; }
        ShowDefaultRecipients();
    }
    private void ShowDefaultRecipients()
    {
        updating = true;
        // The server falls back to the first member when no default is set; the picker shows that member then and sends nothing until the Owner chooses.
        var candidates = toggles.Where(item => members.Contains(item.Bot.Id)).ToArray();
        defaultPicker.SetOptions(candidates.Select(item => new FormOption(item.Bot.Id, item.Bot.DisplayName)));
        defaultPicker.SelectId(defaultBot.Length != 0 ? defaultBot : candidates.OrderBy(item => item.Bot.Id, StringComparer.Ordinal).FirstOrDefault().Bot?.Id ?? ""); updating = false;
    }
    internal void AskDelete()
    {
        if (id is null) return;
        ShowAlert(EditorText.RoomDeleteTitle(original.Name), EditorText.RoomDeleteMessage, new AlertChoice(LinuxStrings.MemberEditors_AskDelete_1, () => _ = DeleteAsync(), Destructive: true), new AlertChoice(LinuxStrings.EditorForm_CloseLabel_2, Bold: true));
    }
    private void Fail(string message) => ShowAlert(EditorText.RoomErrorTitle, message, new AlertChoice(LinuxStrings.ApprovalsViews_NotUsable_1, Bold: true));
    internal Task DeleteAsync() => RunAsync(async () =>
    {
        if (id is null) return;
        try { await workspace.Management.DeleteRoomAsync(id, Token); }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { Fail(EditorText.Failure(error)); return; }
        await workspace.RefreshManagementAsync(); Close();
    });
    public override Task SaveAsync() => !CanSave ? Task.CompletedTask : RunAsync(async () =>
    {
        if (string.IsNullOrWhiteSpace(name.Text)) { Fail(EditorText.RoomNameRequired); return; }
        var edited = new RoomSettings(name.Text.Trim(), purpose.Text ?? "", members.Order(StringComparer.Ordinal).ToArray(), avatar.Value, defaultBot.Length == 0 ? null : defaultBot);
        var api = workspace.Management;
        try
        {
            if (id is null) await api.CreateRoomAsync(edited, Token);
            else { var changes = edited.ChangesFrom(original); if (changes.Count != 0) await api.UpdateRoomAsync(id, changes, Token); }
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { Fail(EditorText.RoomSaveFailure(error)); return; }
        await workspace.RefreshManagementAsync(); Close();
    });
}

// Mac WindowGroup("メンバーを編集"): the edit form in a window of its own (1120x900, at least 600x500) with キャンセル / 保存 at the top.
public sealed class MemberEditorWindow : Window
{
    private readonly MemberEditorView view;
    private readonly Button cancel, save;
    public MemberEditorView View => view;
    // openChart: where the member's chart buttons open a chart; the Linux window has the inspector for that, so only Android (no inspector) passes it.
    public MemberEditorWindow(LinuxWorkspace workspace, string id, Action? manageTerminals = null, Action<string>? openChart = null)
    {
        Background = BellTheme.ConversationBackground;
        Title = LinuxStrings.MemberEditors_MemberEditorWindow_1; Width = 1120; Height = 900; MinWidth = 600; MinHeight = 500; WindowStartupLocation = WindowStartupLocation.CenterOwner;
        // F15: the 1120x900 window is cut down to the working area of the screen it opens on.
        Opened += (_, _) => { if (Screens.ScreenFromWindow(this)?.WorkingArea is { } area) { var scale = Screens.ScreenFromWindow(this)!.Scaling; Width = Math.Min(Width, area.Width / scale); Height = Math.Min(Height, area.Height / scale); } };
        view = new MemberEditorView(workspace, id, manageTerminals) { Closer = Close };
        var white = Brushes.White;
        cancel = Capsule(LinuxStrings.EditorForm_CloseLabel_2, white, Ink, 16, 13, new Thickness(14, 6)); save = Capsule(LinuxStrings.EditorForm_SaveLabel_1, white, Ink, 16, 13, new Thickness(14, 6)); save.Margin = new Thickness(8, 0, 0, 0);
        cancel.FontWeight = save.FontWeight = FontWeight.Normal;
        cancel.Click += (_, _) => { if (view.CanClose) Close(); }; save.Click += async (_, _) => await view.SaveAsync();
        var bar = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 8, 14, 8) }; bar.Children.Add(cancel); bar.Children.Add(save);
        var dock = new DockPanel(); DockPanel.SetDock(bar, Dock.Top); dock.Children.Add(bar);
        if (openChart is not null)
        {
            var chartButtons = new StackPanel { Margin = new Thickness(20, 0, 20, 8) }; DockPanel.SetDock(chartButtons, Dock.Top); dock.Children.Add(chartButtons);
            MemberCharts? charts = null; charts = new(workspace, openChart, () => charts!.Fill(chartButtons)); charts.Show(id);
        }
        dock.Children.Add(view); Content = dock;
        view.CanSaveChanged += Sync; Sync();
        Closing += (_, args) => { if (!view.CanClose && !view.IsClosing) args.Cancel = true; };
        Closed += (_, _) => view.Dispose();
    }
    public Task InitializeAsync() => view.InitializeAsync();
    private void Sync() { cancel.Content = view.CloseLabel; cancel.IsEnabled = view.CanClose; save.IsEnabled = view.CanSave; AutomationProperties.SetName(cancel, view.CloseLabel); }
}
