using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;
using Microsoft.Win32;
using static BellTeam.App.SettingsUi;
using static BellTeam.App.EditorFormView;

namespace BellTeam.App;

// Mac BotEditor's AI section: CLI, モデル (CLIの既定 / the catalog / その他 with a モデルID), エフォート, and the ファストモード switch with its reason.
public sealed class ModelPicker : Border
{
    private const string Custom = "__custom__";
    private readonly ModelSelection selection;
    private readonly GroupCard card = new();
    private readonly ComboBox harness, model, effort;
    private readonly TextBox custom;
    private readonly Border cliRow, modelRow, customRow, effortRow, loadingRow, reasonRow, configRow;
    // Auto + * so the sentence wraps inside the card (a horizontal StackPanel measures it unbounded and clips it).
    private readonly Grid configLine = new() { ColumnDefinitions = { new ColumnDefinition { Width = GridLength.Auto }, new ColumnDefinition() } };
    private readonly (Grid Row, System.Windows.Controls.Primitives.ToggleButton Switch) fastRowParts = SettingsUi.SwitchRow(AppStrings.MemberEditors_fastRowParts_1);
    private System.Windows.Controls.Primitives.ToggleButton fast => fastRowParts.Switch;
    private readonly (Grid Row, System.Windows.Controls.Primitives.ToggleButton Switch) lockRowParts = SettingsUi.SwitchRow(AppStrings.MemberEditors_lockRowParts_1);
    private System.Windows.Controls.Primitives.ToggleButton locked => lockRowParts.Switch;
    private readonly TextBlock reason = Text("", 12, Red);
    // harness-cli.md: the server's own sentence for an AI that is not installed, shown under the CLI row as given.
    private readonly TextBlock installNote = Text("", 13, Orange);
    private readonly TextBlock installHint = Text(AppStrings.MemberEditors_installHint_1, 13, Muted);
    private readonly Border installRow;
    private Dictionary<string, HarnessCliInstall> installs = [];
    private List<FormOption> baseHarnesses;
    private readonly HarnessList listed;
    private readonly string saved;
    private bool updating;
    // one-send.machine.json
    private readonly OneSend loadingFlight = new() { Sending = true };
    private bool loading { get => loadingFlight.Sending; set => loadingFlight.Sending = value; }
    private string? loadError;
    public event Action? Edited;
    internal System.Windows.Controls.Primitives.ToggleButton FastToggle => fast;
    internal System.Windows.Controls.Primitives.ToggleButton LockToggle => locked;
    internal Border LockRow { get; }
    internal TextBlock FastReason => reason;
    public ModelPicker(BotSettings initial, HarnessList? harnesses = null, bool isNew = false)
    {
        listed = harnesses ?? HarnessList.Unanswered;
        // A new member's preselection stays today's unless the server's list does not offer it (app-harness-list.md rule 6).
        saved = isNew && listed.Answered ? HarnessList.Default(listed.Choices(HarnessList.Member, [], null), initial.Harness) : initial.Harness;
        selection = new(saved, initial.Model, initial.ReasoningEffort);
        baseHarnesses = HarnessOptions();
        harness = Combo("CLI", baseHarnesses); model = Combo(AppStrings.MemberEditors_ModelPicker_2, []); effort = Combo(AppStrings.MemberEditors_ModelPicker_3, []);
        var customField = Field(AppStrings.MemberEditors_ModelPicker_4, ""); custom = customField.Box; custom.CharacterCasing = CharacterCasing.Normal;
        var spinner = new StackPanel { Orientation = Orientation.Horizontal }; spinner.Children.Add(new Spinner { Width = 16, Height = 16, Stroke = Muted, Margin = new Thickness(0, 0, 8, 0) }); spinner.Children.Add(Text(EditorText.LoadingModels, 13, Secondary));
        cliRow = Labeled("CLI", harness); modelRow = Labeled(AppStrings.MemberEditors_ModelPicker_2, model); customRow = Row(customField.Element); effortRow = Labeled(AppStrings.MemberEditors_ModelPicker_3, effort); loadingRow = Row(spinner);
        var fastRow = Row(fastRowParts.Row); var noteRow = Row(Text(EditorText.FastModeNote, 12, Muted)); reasonRow = Row(reason); configRow = Row(configLine); installRow = Row(new StackPanel { Children = { installNote, installHint } });
        // a317: the Owner's switch for the AI settings (same position and wording as Linux a318); absent on a BellTeam that predates configurationLocked.
        LockRow = Row(lockRowParts.Row); var lockNote = Row(Text(EditorText.LockNote, 12, Muted));
        // Older servers may still report a notice for a stored harness.
        if (initial.HarnessNotice is { } retired) card.Add(Row(Text(retired, 13, Orange)));
        foreach (var row in new UIElement[] { loadingRow, cliRow, installRow, modelRow, customRow, effortRow, fastRow, noteRow, reasonRow, LockRow, lockNote, configRow }) card.Add(row);
        card.SetVisible(installRow, false); card.SetVisible(configRow, false); card.SetVisible(LockRow, initial.ConfigurationLocked is not null); card.SetVisible(lockNote, initial.ConfigurationLocked is not null);
        locked.IsChecked = initial.ConfigurationLocked == true; System.Windows.Automation.AutomationProperties.SetName(locked, AppStrings.MemberEditors_ModelPicker_7);
        locked.Checked += (_, _) => Edited?.Invoke(); locked.Unchecked += (_, _) => Edited?.Invoke();
        Child = card; CornerRadius = new CornerRadius(10); Background = Brushes.White;
        fast.IsChecked = initial.FastMode;
        fast.Checked += (_, _) => { RenderFast(); Edited?.Invoke(); }; fast.Unchecked += (_, _) => { RenderFast(); Edited?.Invoke(); };
        harness.SelectionChanged += (_, _) => { if (updating || harness.SelectedValue is not string id) return; selection.SelectHarness(id); Render(); Edited?.Invoke(); };
        model.SelectionChanged += (_, _) =>
        {
            if (updating || model.SelectedValue is not string id) return;
            selection.SelectModel(id == Custom ? custom.Text : id); RenderEffort(); ShowRows(); Edited?.Invoke();
        };
        custom.TextChanged += (_, _) => { if (updating || !CustomSelected) return; selection.SelectModel(custom.Text); RenderEffort(); Edited?.Invoke(); };
        effort.SelectionChanged += (_, _) => { if (updating || effort.SelectedValue is not string id) return; selection.Effort = id; Edited?.Invoke(); };
        Render();
    }
    private bool CustomSelected => model.SelectedValue as string == Custom;
    private static ComboBox Combo(string label, IEnumerable<FormOption> options) => Popup(label, options, null);
    public async Task LoadAsync(ManagementApi api, CancellationToken token)
    {
        try { selection.SetCatalog((await api.Api.GetAsync<ModelsResponse>("/api/models", token)).Models); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception exception) { loadError = exception.Message; }
        // Unreadable (an older server, a failed read): no sentence, the picker behaves as before.
        try { installs = (await new HarnessAuthenticationApi(api.Api).ListAsync(token)).Harnesses.Where(item => item.Install is not null).ToDictionary(item => item.Id, item => item.Install!); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception) { installs = []; }
        loading = false; Render();
    }
    private void ShowRows()
    {
        card.SetVisible(loadingRow, loading);
        foreach (var row in new[] { cliRow, modelRow, effortRow }) card.SetVisible(row, !loading);
        card.SetVisible(customRow, !loading && CustomSelected);
    }
    // Without the server's list, Gemini Web and OpenCode appear only once the catalog lists them (SeatControlApi.MemberToday).
    private List<FormOption> HarnessOptions() => listed.Choices(HarnessList.Member, SeatControlApi.MemberToday(selection.Catalog.Keys.ToArray(), saved), saved)
        .Select(choice => new FormOption(choice.Id, choice.Retired ? AppStrings.MemberEditors_ModelPicker_1(choice.Label) : choice.Label)).ToList();
    private void Render()
    {
        updating = true;
        var options2 = HarnessOptions();
        if (!options2.SequenceEqual(baseHarnesses)) { baseHarnesses = options2; harness.ItemsSource = options2; }
        harness.SelectedValue = selection.Harness;
        var missing = installs.GetValueOrDefault(selection.Harness) is { } cli && cli.CannotRun ? cli : null;
        installNote.Text = missing?.Message ?? ""; card.SetVisible(installRow, missing is not null);
        var catalog = selection.Catalog.GetValueOrDefault(selection.Harness);
        var options = new List<FormOption> { new("", AppStrings.MemberEditors_Render_1) };
        options.AddRange((catalog?.Models ?? []).Select(choice => new FormOption(choice.Id, choice.Label))); options.Add(new(Custom, AppStrings.MemberEditors_Render_2));
        model.ItemsSource = options;
        var known = options.Any(option => option.Id == selection.Model);
        model.SelectedValue = known ? selection.Model : Custom;
        custom.Text = known ? "" : selection.Model;
        // Mac .disabled(catalog[harness]?.error != nil): a catalog that reported an error cannot be chosen from.
        model.IsEnabled = effort.IsEnabled = catalog?.Error is null;
        updating = false; ShowRows(); RenderEffort();
    }
    private void RenderEffort()
    {
        updating = true;
        var choices = new List<FormOption> { new("", AppStrings.MemberEditors_Render_1) };
        choices.AddRange(selection.Efforts.Where(value => value.Length != 0).Select(value => new FormOption(value, EffortText.Label(value))));
        if (selection.Effort.Length != 0 && !choices.Any(choice => choice.Id == selection.Effort)) choices.Add(new(selection.Effort, AppStrings.MemberEditors_ModelPicker_1(selection.Effort)));
        effort.ItemsSource = choices; effort.SelectedValue = selection.Effort; updating = false;
        RenderFast();
    }
    // Mac fastModeUnavailableReason, in the Mac order: still loading, no catalog, an empty モデルID, then what the catalog says.
    private string? FastReasonText()
    {
        if (loading) return EditorText.FastLoading;
        if (!selection.Catalog.ContainsKey(selection.Harness)) return loadError ?? AppStrings.MemberEditors_FastReasonText_1;
        if (CustomSelected && string.IsNullOrWhiteSpace(custom.Text)) return EditorText.FastCustomEmpty;
        return selection.FastUnavailableReason;
    }
    private void RenderFast()
    {
        var text = FastReasonText();
        fast.IsEnabled = fast.IsChecked == true || text is null;
        // The install sentence under the CLI row already says why; do not say it twice.
        var shown = text is not null && !(selection.CliMissing && installNote.Text.Length != 0);
        reason.Text = text ?? ""; reason.Visibility = shown ? Visibility.Visible : Visibility.Collapsed; card.SetVisible(reasonRow, shown);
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
            var icon = Glyph(state switch { "pending" => "", "accepted" => "", _ => "" }, 12, color); icon.VerticalAlignment = VerticalAlignment.Top; icon.Margin = new Thickness(0, 2, 6, 0);
            configLine.Children.Add(icon);
        }
        var sentence = Text(text, 12, color); Grid.SetColumn(sentence, 1); configLine.Children.Add(sentence);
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
    private static readonly Brush Mint = SecretCard.Frozen(Color.FromRgb(0x0A, 0x73, 0x61));
    private readonly Workspace workspace;
    private readonly string? id;
    private BotSettings original = new() { Name = "", Harness = "codex" };
    private Dictionary<string, object?> submitted = [];
    private Outcome? outcome;
    private BotSettings? submittedSettings;
    private Exception? outcomeError;
    private string? errorText;
    // stale-read.machine.json
    private readonly StaleRead deletionUnconfirmedRead = new();
    private bool deletionUnconfirmed { get => deletionUnconfirmedRead.Stale; set => deletionUnconfirmedRead.Stale = value; }
    private TextBox name = null!, position = null!, profile = null!, personality = null!, speech = null!, role = null!;
    private ComboBox color = null!;
    private ComboBox? jobTitle;
    private UIElement? jobTitleRow;
    // What the server gives a new member (the general preset, else none): the choice is written only when it differs.
    private string createDefaultTitle = "";
    private ModelPicker models = null!;
    private AvatarPicker? avatar;
    private BotImageFields? small, large;
    private readonly GroupCard imageCard = new();
    private readonly StackPanel notices = new(), deleteHost = new();
    private readonly List<UIElement> lockable = [];
    private bool canEditImages;
    private MemberTerminalSection terminal = null!;
    public Task ModelLoad { get; private set; } = Task.CompletedTask;
    // The large preview in the 画像 section has been decoded (the render waits for it).
    public Task ImagesReady { get; private set; } = Task.CompletedTask;
    public MemberEditorView(Workspace workspace, string? id) : base(workspace)
    {
        this.workspace = workspace; this.id = id;
        workspace.RosterChanged += RosterChanged;
    }
    public override void Dispose() { workspace.RosterChanged -= RosterChanged; terminal?.Dispose(); base.Dispose(); }
    internal MemberTerminalSection Terminal => terminal;
    private bool DeletionPending => id is not null && workspace.BotDeletionPending(id);
    private bool Locked => DeletionPending || deletionUnconfirmed;
    private bool HasSavedResult => outcome is Outcome.Saved or Outcome.Confirmed;
    protected override bool SaveBlocked => Locked;
    public override string CloseLabel => HasSavedResult || Locked ? AppStrings.ApprovalsWindow_NotUsable_1 : AppStrings.EditorForm_CloseLabel_1;
    internal string NameText => name.Text;
    internal string? ErrorText => errorText;

    public async Task InitializeAsync()
    {
        var loading = Text(AppStrings.FeatureEditor_InitializeAsync_1, 13, Secondary, null, new Thickness(20, 16, 0, 0)); Form.Children.Add(loading);
        try
        {
            var api = workspace.Management;
            if (id is not null) original = (await api.GetBotAsync(id, Token)).Bot;
            Token.ThrowIfCancellationRequested();
            Form.Children.Remove(loading); Build(api); Ready = true; Notify();
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception error) { loading.Text = UserError.Text(error); loading.Foreground = Red; }
    }

    private async Task LoadJobTitlesAsync(ManagementApi api)
    {
        try
        {
            var titles = (await JobTitles.ListAsync(api.Api, Token)).Titles; Token.ThrowIfCancellationRequested();
            var current = original.JobTitleId ?? (titles.Any(title => title.Id == "general") ? "general" : "");
            if (id is null) createDefaultTitle = current;
            var options = new List<FormOption> { new("", AppStrings.JobTitles_None) }; options.AddRange(titles.Select(title => new FormOption(title.Id, title.Name)));
            jobTitle!.ItemsSource = options; jobTitle.SelectedValue = current; jobTitle.IsEnabled = true; if (jobTitleRow is not null) jobTitleRow.Visibility = Visibility.Visible;
            jobTitle.SelectionChanged += (_, _) => Edited();
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        // A server without job titles (create screen): the row simply stays hidden.
        catch (Exception error) when (id is null) { _ = error; }
        catch (Exception error) { errorText = JobTitleText.Error(error); RenderNotices(); }
    }
    private void Build(ManagementApi api)
    {
        var edited = new Action(Edited);
        // メンバー
        var member = new GroupCard();
        var nameField = LabeledField(AppStrings.MemberEditors_Build_1, original.Name, AppStrings.MemberEditors_Build_2); name = nameField.Box; var positionField = LabeledField(AppStrings.MemberEditors_Build_3, original.Position, AppStrings.MemberEditors_Build_4); position = positionField.Box;
        color = Popup(AppStrings.MemberEditors_Build_5, [new("violet", AppStrings.MemberEditors_Build_6), new("rose", AppStrings.MemberEditors_Build_7), new("indigo", AppStrings.MemberEditors_Build_8)], original.Color);
        if (id is null)
        {
            avatar = new AvatarPicker("", name: "", color: original.Color, changeLabel: AppStrings.MemberEditors_Build_9, keepSelection: true) { HorizontalAlignment = HorizontalAlignment.Center };
            avatar.Chosen += chosen => { small = chosen.Selection is { } selection ? BotImageFields.From(AvatarVariant.Small, selection) : small; Edited(); RenderImages(); };
            member.Add(Row(avatar, 0));
        }
        member.Add(nameField.Row); member.Add(positionField.Row);
        // A job title is changed with PUT /api/bots/:id/job-title, never in the profile save; shown only for a saved member on a server that has them.
        // A new member shows it only once GET /api/job-titles answers (the choice is written after the create, see CreateAsync).
        if (id is null || original.JobTitleId is not null) { jobTitle = Popup(AppStrings.MemberEditors_JobTitle, [new("", AppStrings.JobTitles_None)], ""); jobTitle.IsEnabled = false; var titleRow = Labeled(AppStrings.MemberEditors_JobTitle, jobTitle); if (id is null) { titleRow.Visibility = Visibility.Collapsed; jobTitleRow = titleRow; } member.Add(titleRow); InitialLoads.Add(LoadJobTitlesAsync(api)); }
        member.Add(Labeled(AppStrings.MemberEditors_Build_5, color));
        if (id is not null && workspace.MemberEntry(id) is { } opened) Form.Children.Add(Header(opened));
        name.TextChanged += (_, _) => { avatar?.SetIdentity(name.Text, (string?)color.SelectedValue ?? "violet"); SyncHeader(); Edited(); }; position.TextChanged += (_, _) => { SyncHeader(); Edited(); };
        color.SelectionChanged += (_, _) => { avatar?.SetIdentity(name.Text, (string?)color.SelectedValue ?? "violet"); Edited(); };
        Form.Children.Add(Section(AppStrings.MemberEditors_Build_11, member));
        if (avatar is not null) InitialLoads.Add(avatar.LoadAsync());
        // 画像 (a new member only: an existing member's images are changed from the inspector)
        if (id is null) { canEditImages = workspace.Bots.Any(bot => bot.AvatarLargeVersion is not null); if (avatar is not null) avatar.IsEnabled = canEditImages; RenderImages(); Form.Children.Add(Section(AppStrings.MemberEditors_Build_12, imageCard)); }
        // AI
        models = new ModelPicker(original, workspace.Harnesses, id is null); models.Edited += edited; ModelLoad = models.LoadAsync(api, Token); InitialLoads.Add(ModelLoad); ShowConfiguration();
        Form.Children.Add(Section("AI", models));
        terminal = new MemberTerminalSection(workspace.Terminals, id is null || original.TerminalId is not null, original.TerminalId ?? "", edited);
        Form.Children.Add(Section(AppStrings.TerminalsView_TerminalEditorView_4, terminal.Card));
        InitialLoads.Add(workspace.Terminals.RefreshAsync(Token));
        // プロフィール
        var profileCard = new GroupCard();
        var rows = new[] { Paragraph(AppStrings.MemberEditors_Build_14, original.ProfileText), Paragraph(AppStrings.MemberEditors_Build_15, original.Personality), Paragraph(AppStrings.MemberEditors_Build_16, original.SpeechStyle), Paragraph(AppStrings.MemberEditors_Build_17, original.Role) };
        foreach (var row in rows) { profileCard.Add(row.Row); row.Box.TextChanged += (_, _) => Edited(); }
        (profile, personality, speech, role) = (rows[0].Box, rows[1].Box, rows[2].Box, rows[3].Box);
        Form.Children.Add(Section(AppStrings.MemberEditors_Build_18, profileCard));
        Form.Children.Add(deleteHost); Form.Children.Add(notices);
        RenderDelete(); RenderNotices(); Lock();
    }
    // Mac BotEditor: whose editor this is, at a glance; the name and the position follow what is typed below.
    private TextBlock headerName = null!, headerPosition = null!;
    private string openedName = "";
    private Border Header(ConversationEntry opened)
    {
        openedName = opened.Name;
        var row = new Grid(); row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); row.ColumnDefinitions.Add(new ColumnDefinition());
        row.Children.Add(new AvatarTile { Entry = opened, Workspace = workspace, Width = 64, Height = 64, VerticalAlignment = VerticalAlignment.Center });
        var names = new StackPanel { Margin = new Thickness(14, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center }; Grid.SetColumn(names, 1); row.Children.Add(names);
        headerName = Text("", 22, Ink, FontWeights.Bold); headerPosition = Text("", 14, Muted, null, new Thickness(0, 3, 0, 0)); names.Children.Add(headerName); names.Children.Add(headerPosition);
        SyncHeader();
        return new Border { Child = row, Background = Brushes.White, CornerRadius = new CornerRadius(10), Padding = new Thickness(16, 12, 16, 12), Margin = new Thickness(0, 14, 0, 0) };
    }
    private void SyncHeader()
    {
        if (headerName is null) return;
        headerName.Text = name.Text.Length == 0 ? openedName : name.Text; headerPosition.Text = position.Text; headerPosition.Visibility = position.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
    }
    private StackPanel Section(string header, UIElement group, string? footer = null) { var section = FormSection(header, group, footer); lockable.Add(section); return section; }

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
        imageCard.Add(Row(LinkButton(AppStrings.MemberEditors_RenderImages_1, () => _ = ReopenAsync(AvatarVariant.Small), smallRender.Length != 0 && canEditImages)));
        if (smallRender.Length != 0 && (small?.Source ?? "").Length == 0) imageCard.Add(Row(Text(EditorText.SmallNoSource, 13, Secondary)));
        var largeRender = large?.Render ?? "";
        var pick = new Button { Padding = new Thickness(0), Margin = new Thickness(0), HorizontalAlignment = HorizontalAlignment.Left, IsEnabled = canEditImages }; pick.SetResourceReference(StyleProperty, "QuietButton");
        var content = new StackPanel(); var preview = new Border { Width = 160, Height = 160, CornerRadius = new CornerRadius(14), HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 0, 0, 8), Visibility = Visibility.Collapsed, ClipToBounds = true };
        content.Children.Add(preview); content.Children.Add(Text(AppStrings.MemberEditors_RenderImages_2, 13, Violet)); pick.Content = content; pick.Click += async (_, _) => await PickLargeAsync();
        System.Windows.Automation.AutomationProperties.SetName(pick, AppStrings.MemberEditors_RenderImages_2);
        imageCard.Add(Row(pick));
        ImagesReady = ShowLargePreviewAsync(preview, largeRender.Length != 0 ? largeRender : smallRender);
        imageCard.Add(Row(LinkButton(AppStrings.MemberEditors_RenderImages_4, () => _ = ReopenAsync(AvatarVariant.Large), largeRender.Length != 0 && canEditImages)));
        if (largeRender.Length != 0)
        {
            if ((large?.Source ?? "").Length == 0) imageCard.Add(Row(Text(EditorText.LargeNoSource, 13, Secondary)));
            imageCard.Add(Row(LinkButton(AppStrings.MemberEditors_RenderImages_5, () => { large = BotImageFields.Cleared(AvatarVariant.Large); Edited(); RenderImages(); }, canEditImages)));
        }
    }
    // Mac AvatarPortraitCache.image(for:): the picture shown above 大画像を変更 is the large image, or the small one standing in for it.
    private static async Task ShowLargePreviewAsync(Border preview, string dataUrl)
    {
        if (dataUrl.Length == 0) return;
        try { var bitmap = await AvatarHost.DecodeAsync(dataUrl); preview.Background = new ImageBrush(bitmap) { Stretch = Stretch.UniformToFill }; preview.Visibility = Visibility.Visible; }
        catch (Exception) { /* the picture is a courtesy; the buttons below still work */ }
    }
    private async Task PickLargeAsync()
    {
        var file = new OpenFileDialog { Filter = AppStrings.AvatarActions_ChangeAsync_1 };
        var host = AvatarHost.Of(this);
        if ((host?.OwnerWindow is { } owner ? file.ShowDialog(owner) : file.ShowDialog()) != true) return;
        try
        {
            var loaded = await ImageCodec.ReadAsync(file.FileName);
            var chosen = await (host ?? throw new InvalidOperationException(AppStrings.AvatarEditor_ChooseAsync_2)).CropAsync(loaded.Preview, AvatarVariant.Large, null, true);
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
            var chosen = await (AvatarHost.Of(this) ?? throw new InvalidOperationException(AppStrings.AvatarEditor_ChooseAsync_2)).CropAsync(image, variant, source.Length == 0 ? null : fields!.Crop, true);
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
        var group = new GroupCard();
        if (Locked)
        {
            group.Add(Row(Text(DeletionPending ? EditorText.DeletePending : EditorText.DeleteUnconfirmed, 12, Muted)));
            group.Add(Row(LinkButton(AppStrings.MemberEditors_RenderDelete_1, () => _ = ConfirmDeletionAsync())));
        }
        // Mac #1116: a bordered red button with the trash icon, as wide as the form.
        else { var delete = InspectorUi.Bordered(AppStrings.MemberEditors_RenderDelete_2, "", wide: true, destructive: true); delete.HorizontalAlignment = HorizontalAlignment.Stretch; delete.Click += (_, _) => AskDelete(); group.Add(Row(delete)); }
        deleteHost.Children.Add(FormSection(null, group, EditorText.MemberDeleteFooter));
    }
    internal void AskDelete()
    {
        if (id is null || Locked) return;
        var shown = workspace.Conversations.FirstOrDefault(entry => entry.Target == new ChatTarget(id, false))?.Name ?? original.Name;
        ShowAlert(EditorText.MemberDeleteTitle(shown), EditorText.MemberDeleteMessage, new AlertChoice(AppStrings.MemberEditors_AskDelete_1, () => _ = DeleteAsync(), Destructive: true), new AlertChoice(AppStrings.EditorForm_CloseLabel_1, Bold: true));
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
    // Render seam: the state a lost DELETE answer leaves.
    internal void ShowDeletionUnconfirmedForRender() { deletionUnconfirmed = true; errorText = EditorText.Failure(new BellApiException(AppStrings.App_xaml_OnStartup_31)); RenderDelete(); RenderNotices(); Lock(); }

    // ---- 保存 ----
    public override async Task SaveAsync()
    {
        if (!CanSave) return;
        await RunAsync(async () =>
        {
            var api = workspace.Management;
            errorText = null; outcome = null; outcomeError = null; submitted = []; RenderNotices();
            if (string.IsNullOrWhiteSpace(name.Text)) { errorText = EditorText.NameRequired; RenderNotices(); return; }
            var chosenTitle = jobTitle is { IsEnabled: true } ? (string?)jobTitle.SelectedValue ?? "" : null;
            var titleChanged = id is not null && chosenTitle is not null && chosenTitle != (original.JobTitleId ?? "");
            if (titleChanged)
            {
                try { await JobTitles.AssignAsync(api.Api, id!, chosenTitle!, Token); original = original with { JobTitleId = chosenTitle }; }
                catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
                catch (Exception error) { errorText = JobTitleText.Error(error); RenderNotices(); return; }
            }
            BotSettings edited;
            try { edited = models.Apply(original with { Name = name.Text, Position = position.Text, ProfileText = profile.Text, Personality = personality.Text, SpeechStyle = speech.Text, Role = role.Text, Color = (string?)color.SelectedValue ?? original.Color }); }
            catch (ArgumentException invalid) { errorText = invalid.Message; RenderNotices(); return; }
            // Members derives the workspace from the selected terminal.
            edited = edited with { ProjectRoot = null };
            if (terminal.BindingAvailable) edited = edited with { TerminalId = terminal.TerminalId };
            if (id is null) { await CreateAsync(api, edited); return; }
            submitted = edited.ChangesFrom(original); submittedSettings = edited;
            if (submitted.Count == 0) { if (titleChanged) await workspace.RefreshManagementAsync(); Close(); return; }
            BotSettingsResponse saved;
            try { saved = await api.SaveBotAsync(id, submitted, Token); }
            catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
            // No answer, or a server error: it may have saved. Read it back (never send again); the read decides what the owner is told.
            catch (Exception error) when (BellApiException.IsResultUnconfirmed(error)) { await ReadBackAsync(api, edited); RenderNotices(); Notify(); return; }
            catch (Exception error) { errorText = SaveRefusal(error) ?? UserError.Text(error); RenderNotices(); return; }
            models.SetSavedFastMode(saved.Bot.FastMode); models.SetSavedLocked(saved.Bot.ConfigurationLocked); original = edited with { FastMode = saved.Bot.FastMode, ConfigurationLocked = saved.Bot.ConfigurationLocked ?? edited.ConfigurationLocked };
            await workspace.RefreshManagementAsync();
            if (saved.Applying) { outcome = Outcome.Saved; RenderNotices(); Notify(); return; }
            Close();
        });
    }
    private string? SaveRefusal(Exception error)
        => TerminalErrorText.Code(error) is { } code ? TerminalErrorText.Member(code, workspace.Terminals.Find(terminal.TerminalId)?.Os ?? TerminalOS.Macos) : null;

    private async Task CreateAsync(ManagementApi api, BotSettings edited)
    {
        BotSettingsResponse created;
        try { created = await api.CreateBotAsync(edited, new[] { small, large }.OfType<BotImageFields>().ToArray(), Token); }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { errorText = SaveRefusal(error) ?? EditorText.Failure(error); RenderNotices(); return; }
        // The member exists now, so a failed assignment is reported outside this form (saving again would create a second member).
        if (jobTitle is { IsEnabled: true } && (string?)jobTitle.SelectedValue is { } chosen && chosen != createDefaultTitle && created.Bot.Id is { Length: > 0 } createdId)
        {
            try { await JobTitles.AssignAsync(api.Api, createdId, chosen, Token); }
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
        var group = new GroupCard(); var mint = Mint;
        switch (outcome)
        {
            case Outcome.Saved: group.Add(Row(Text(EditorText.Applying, 12, mint))); break;
            case Outcome.Confirmed: group.Add(Row(Text(EditorText.SaveConfirmed, 12, mint))); break;
            case Outcome.Different: group.Add(Row(Text(EditorText.SaveDifferent, 12, Red))); group.Add(Row(LinkButton(AppStrings.AvatarActions_Rebuild_4, () => _ = ConfirmSaveAsync()))); break;
            case Outcome.Unconfirmed: group.Add(Row(Text(EditorText.SaveUnconfirmed(outcomeError ?? new BellApiException("")), 12, Red))); group.Add(Row(LinkButton(AppStrings.AvatarActions_Rebuild_4, () => _ = ConfirmSaveAsync()))); break;
        }
        if (errorText is not null) group.Add(Row(Text(errorText, 12, Red)));
        if (group.Count == 0) return;
        var holder = new StackPanel { Margin = new Thickness(0, 14, 0, 0) }; holder.Children.Add(group); notices.Children.Add(holder);
    }

    internal void ChooseTerminalForRender(string nameText, string terminalId) { name.Text = nameText; terminal.Picker.SelectedValue = terminalId; }
}

// Mac RoomEditor: ルーム (photo, name, shared work), メンバー, デフォルト送信先, and 削除 for an existing room. Failures open the 操作を完了できませんでした alert.
public sealed class RoomEditorView : EditorFormView
{
    private readonly Workspace workspace;
    private readonly string? id;
    private RoomSettings original = new("", "", [], "", null);
    private readonly HashSet<string> members = [];
    private string defaultBot = "";
    private TextBox name = null!, purpose = null!;
    private AvatarPicker avatar = null!;
    private ComboBox defaultPicker = null!;
    private TextBlock defaultCaption = null!;
    internal ComboBox DefaultPicker => defaultPicker;
    internal string DefaultCaption => defaultCaption.Text;
    private readonly GroupCard joined = new(), adding = new();
    private readonly List<UIElement> candidateRows = [];
    private TextBlock joinedHeader = null!;
    private TextBox search = null!;
    private bool updating, showAll;
    public RoomEditorView(Workspace workspace, string? id) : base(workspace) { this.workspace = workspace; this.id = id; }
    public async Task InitializeAsync()
    {
        var loading = Text(AppStrings.FeatureEditor_InitializeAsync_1, 13, Secondary, null, new Thickness(20, 16, 0, 0)); Form.Children.Add(loading);
        try
        {
            var api = workspace.Management;
            if (id is not null) original = RoomSettings.From((await api.Api.GetAsync<RoomResponse>(new ChatTarget(id, true).Path, Token)).Room);
            Token.ThrowIfCancellationRequested();
            Form.Children.Remove(loading); Build(); Ready = true; Notify();
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception error) { loading.Text = UserError.Text(error); loading.Foreground = Red; }
    }
    private void Build()
    {
        members.UnionWith(original.MemberIds); defaultBot = original.DefaultBotId ?? "";
        avatar = new AvatarPicker(original.Avatar, name: original.Name, isRoom: true) { HorizontalAlignment = HorizontalAlignment.Center }; InitialLoads.Add(avatar.LoadAsync());
        var nameField = LabeledField(AppStrings.MemberEditors_Build_19, original.Name, AppStrings.MemberEditors_Build_20); name = nameField.Box; var purposeField = LabeledField(AppStrings.MemberEditors_Build_21, original.Purpose, AppStrings.MemberEditors_Build_22, multiline: true); purpose = purposeField.Box;
        Form.Children.Add(FormSection(AppStrings.MemberEditors_Build_23, new GroupCard(Row(avatar, 0), nameField.Row, purposeField.Row)));
        // Mac RoomEditor: the members in the room (each with a remove row), then a search and the others to add.
        var joinedSection = FormSection(AppStrings.MemberEditors_Build_24, joined); joinedHeader = (TextBlock)joinedSection.Children[0]; Form.Children.Add(joinedSection);
        var (searchField, searchBox) = Field(AppStrings.MemberEditors_Build_25, ""); search = searchBox; searchBox.TextChanged += (_, _) => RenderCandidates();
        var searchRow = new Grid(); searchRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(26) }); searchRow.ColumnDefinitions.Add(new ColumnDefinition());
        searchRow.Children.Add(Glyph("\uE721", 13, Secondary)); Grid.SetColumn(searchField, 1); searchRow.Children.Add(searchField); adding.Add(Row(searchRow));
        Form.Children.Add(FormSection(AppStrings.MainWindow_xaml_ShowMemberSheet_1, adding));
        RenderJoined(); RenderCandidates();
        // room-v2: who a send with no chosen recipient goes to (統括); blank = the first member.
        defaultPicker = Popup(AppStrings.MemberEditors_Build_DefaultBot_1, [], defaultBot); defaultPicker.MinWidth = 180;
        defaultPicker.SelectionChanged += (_, _) => { if (!updating && defaultPicker.SelectedValue is string value) { defaultBot = value; ShowCaption(); } };
        var defaultSection = FormSection(AppStrings.MemberEditors_Build_DefaultBot_1, new GroupCard(Labeled(AppStrings.MemberEditors_Build_DefaultBot_1, defaultPicker)), ""); defaultCaption = (TextBlock)defaultSection.Children[^1]; Form.Children.Add(defaultSection); ShowDefaults();
        if (id is not null) { var delete = InspectorUi.Bordered(AppStrings.MemberEditors_Build_30, "", wide: true, destructive: true); delete.HorizontalAlignment = HorizontalAlignment.Stretch; delete.Click += (_, _) => AskDelete(); Form.Children.Add(FormSection(null, new GroupCard(Row(delete)), EditorText.RoomDeleteFooter)); }
    }
    // Mac: removing the default recipient clears the choice; the list offers only the members in the room now.
    private void Toggle(string botId)
    {
        if (!members.Add(botId)) { members.Remove(botId); if (defaultBot == botId) defaultBot = ""; }
        RenderJoined(); RenderCandidates();
    }
    private void RenderJoined()
    {
        joinedHeader.Text = AppStrings.MemberEditors_RenderJoined_1(members.Count); joined.Clear();
        if (members.Count == 0)
        {
            var empty = new StackPanel { Orientation = Orientation.Horizontal }; empty.Children.Add(Glyph("\uE716", 14, Secondary)); empty.Children.Add(Text(AppStrings.MemberEditors_RenderJoined_2, 13, Secondary, null, new Thickness(8, 0, 0, 0)));
            joined.Add(Row(empty));
        }
        foreach (var bot in workspace.Bots.Where(bot => members.Contains(bot.Id))) joined.Add(Row(MemberRow(bot, true)));
        if (defaultPicker is not null) ShowDefaults();
    }
    // Not yet in the room, narrowed by the search text (name, display name, position); the whole list opens on 「すべてのメンバーから選ぶ」.
    private void RenderCandidates()
    {
        foreach (var row in candidateRows) adding.Remove(row);
        candidateRows.Clear();
        var query = search.Text.Trim();
        var found = workspace.Bots.Where(bot => !members.Contains(bot.Id) && (query.Length == 0 || new[] { bot.DisplayName, bot.Name, bot.Position }.Any(text => text.Contains(query, StringComparison.OrdinalIgnoreCase)))).ToArray();
        if (query.Length == 0 && !showAll) candidateRows.Add(Row(LinkButton(AppStrings.MemberEditors_RenderCandidates_1(found.Length), () => { showAll = true; RenderCandidates(); })));
        else if (found.Length == 0) candidateRows.Add(Row(Text(AppStrings.MemberEditors_RenderCandidates_2, 13, Secondary)));
        else foreach (var bot in found) candidateRows.Add(Row(MemberRow(bot, false)));
        foreach (var row in candidateRows) adding.Add(row);
    }
    // One member: face, name, position, and a red minus (remove) or a violet plus (add).
    private Button MemberRow(Bot bot, bool selected)
    {
        var grid = new Grid(); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); grid.ColumnDefinitions.Add(new ColumnDefinition()); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(new AvatarTile { Entry = workspace.MemberEntry(bot.Id), Workspace = workspace, Width = 34, Height = 34, VerticalAlignment = VerticalAlignment.Center });
        var names = new StackPanel { Margin = new Thickness(12, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center }; Grid.SetColumn(names, 1); grid.Children.Add(names);
        names.Children.Add(Text(bot.Name, 13, Ink)); if (bot.Position.Length != 0) { var position = Text(bot.Position, 11, Muted, null, new Thickness(0, 1, 0, 0)); position.TextTrimming = TextTrimming.CharacterEllipsis; names.Children.Add(position); }
        var mark = new Grid { Width = 22, Height = 22, VerticalAlignment = VerticalAlignment.Center }; Grid.SetColumn(mark, 2); grid.Children.Add(mark);
        mark.Children.Add(new System.Windows.Shapes.Ellipse { Fill = selected ? Red : Violet }); var sign = Glyph(selected ? "\uE738" : "\uE710", 11, Brushes.White); sign.HorizontalAlignment = HorizontalAlignment.Center; mark.Children.Add(sign);
        var button = InspectorUi.Plain(grid, selected ? AppStrings.MemberEditors_MemberRow_1(bot.DisplayName) : AppStrings.MemberEditors_MemberRow_2(bot.DisplayName)); button.Click += (_, _) => Toggle(bot.Id);
        return button;
    }
    private void ShowDefaults()
    {
        updating = true;
        defaultPicker.ItemsSource = new[] { new FormOption("", AppStrings.MemberEditors_Build_DefaultBot_3) }.Concat(workspace.Bots.Where(bot => members.Contains(bot.Id)).Select(bot => new FormOption(bot.Id, bot.DisplayName))).ToArray(); defaultPicker.SelectedValue = defaultBot;
        updating = false; ShowCaption();
    }
    // The caption names the role of who a send with no chosen recipient reaches: the chosen member, else the first one.
    private void ShowCaption()
    {
        var id = defaultBot.Length != 0 ? defaultBot : original.MemberIds.FirstOrDefault(members.Contains) ?? members.Order(StringComparer.Ordinal).FirstOrDefault();
        var position = workspace.Bots.FirstOrDefault(bot => bot.Id == id)?.Position ?? "";
        defaultCaption.Text = position.Length == 0 ? AppStrings.MemberEditors_Build_DefaultBot_2 : AppStrings.MemberEditors_Build_DefaultBot_4(position);
    }
    internal void AskDelete()
    {
        if (id is null) return;
        ShowAlert(EditorText.RoomDeleteTitle(original.Name), EditorText.RoomDeleteMessage, new AlertChoice(AppStrings.MemberEditors_AskDelete_1, () => _ = DeleteAsync(), Destructive: true), new AlertChoice(AppStrings.EditorForm_CloseLabel_1, Bold: true));
    }
    private void Fail(string message) => ShowAlert(EditorText.RoomErrorTitle, message, new AlertChoice(AppStrings.ApprovalsWindow_NotUsable_1, Bold: true));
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
        var edited = new RoomSettings(name.Text.Trim(), purpose.Text, members.Order(StringComparer.Ordinal).ToArray(), avatar.Value, defaultBot.Length == 0 ? null : defaultBot);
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
    public MemberEditorWindow(Workspace workspace, string id)
    {
        SetResourceReference(StyleProperty, typeof(Window)); SetResourceReference(BackgroundProperty, "ConversationBackground");
        Title = AppStrings.MemberEditors_MemberEditorWindow_1; Width = Math.Min(1120, SystemParameters.WorkArea.Width); Height = Math.Min(900, SystemParameters.WorkArea.Height); MinWidth = 600; MinHeight = 500; WindowStartupLocation = WindowStartupLocation.CenterOwner;
        view = new MemberEditorView(workspace, id) { Closer = Close };
        cancel = Capsule(AppStrings.EditorForm_CloseLabel_1, Brushes.White, Ink, 16, 13, new Thickness(14, 6, 14, 6)); save = Capsule(AppStrings.EditorForm_SaveLabel_1, Brushes.White, Ink, 16, 13, new Thickness(14, 6, 14, 6)); save.Margin = new Thickness(8, 0, 0, 0);
        System.Windows.Automation.AutomationProperties.SetName(cancel, AppStrings.EditorForm_CloseLabel_1); System.Windows.Automation.AutomationProperties.SetName(save, AppStrings.EditorForm_SaveLabel_1);
        cancel.Click += (_, _) => { if (view.CanClose) Close(); }; save.Click += async (_, _) => await view.SaveAsync();
        var bar = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 8, 14, 8) }; bar.Children.Add(cancel); bar.Children.Add(save);
        var dock = new DockPanel(); DockPanel.SetDock(bar, Dock.Top); dock.Children.Add(bar); dock.Children.Add(view); Content = dock;
        view.CanSaveChanged += Sync; Sync();
        Closing += (_, args) => { if (!view.CanClose && !view.IsClosing) args.Cancel = true; };
        Closed += (_, _) => view.Dispose();
    }
    public Task InitializeAsync() => view.InitializeAsync();
    private void Sync() { cancel.Content = view.CloseLabel; cancel.IsEnabled = view.CanClose; save.IsEnabled = view.CanSave; System.Windows.Automation.AutomationProperties.SetName(cancel, view.CloseLabel); }
}
