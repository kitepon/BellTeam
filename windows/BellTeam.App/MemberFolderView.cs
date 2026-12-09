using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;
using static BellTeam.App.EditorFormView;

namespace BellTeam.App;

// The member binding only selects a terminal. The terminal record owns the workspace folder.
internal sealed class MemberTerminalSection : IDisposable
{
    private readonly TerminalsModel terminals;
    private readonly bool memberFieldsAvailable;
    private readonly Action edited;
    private readonly ComboBox picker = Popup(AppStrings.MemberFolderView_picker_1, [], "");
    private readonly TextBlock calmText, failure = Text("", 14, Red), missing = Text("", 12, Orange);
    private readonly Border loadingRow, calmRow, failedRow, retryRow, pickerRow, missingRow, manageRow;
    private string pickerKey = "";
    private bool updating;
    public GroupCard Card { get; } = new();
    public string TerminalId { get; private set; }
    internal ComboBox Picker => picker;

    public MemberTerminalSection(TerminalsModel terminals, bool memberFieldsAvailable, string terminalId, Action edited)
    {
        this.terminals = terminals; this.memberFieldsAvailable = memberFieldsAvailable; this.edited = edited; TerminalId = terminalId;
        loadingRow = Row(Text(AppStrings.MemberFolderView_MemberTerminalSection_1, 13, Secondary));
        var calm = (Grid)TerminalParts.Calm(""); calmText = (TextBlock)calm.Children[1]; calmRow = Row(calm);
        failedRow = Row(failure); retryRow = Row(LinkButton(AppStrings.MemberFolderView_MemberTerminalSection_2, () => _ = terminals.RefreshAsync()));
        pickerRow = Labeled(AppStrings.MemberFolderView_picker_1, picker);
        picker.SelectionChanged += (_, _) => Picked();
        missingRow = Row(missing);
        manageRow = Row(TerminalParts.IconRow("", AppStrings.MemberFolderView_MemberTerminalSection_10, Violet, () => { if (Application.Current.MainWindow is MainWindow main) { main.ShowSettings(SettingsPage.Terminals); if (main.WindowState == WindowState.Minimized) main.WindowState = WindowState.Normal; main.Activate(); } }));
        foreach (var row in new[] { loadingRow, calmRow, failedRow, retryRow, pickerRow, missingRow, manageRow }) Card.Add(row);
        terminals.Changed += Render; Render();
    }
    public void Dispose() => terminals.Changed -= Render;

    public bool BindingAvailable => terminals.State == TerminalListState.Supported && memberFieldsAvailable;
    private bool SavedMissing => TerminalId.Length != 0 && terminals.Find(TerminalId) is null;

    private void Picked()
    {
        if (updating || picker.SelectedValue is not string next || next == TerminalId) return;
        TerminalId = next; edited(); Render();
    }

    private void Show(Border row, bool shown) => Card.SetVisible(row, shown);
    public void Render()
    {
        var state = terminals.State; var usable = BindingAvailable;
        Show(loadingRow, state == TerminalListState.NotLoaded);
        calmText.Text = state == TerminalListState.Unsupported ? AppStrings.MemberFolderView_Render_1 : AppStrings.MemberFolderView_Render_2;
        Show(calmRow, state == TerminalListState.Unsupported || state == TerminalListState.Supported && !memberFieldsAvailable);
        failure.Text = terminals.FailedMessage ?? ""; Show(failedRow, state == TerminalListState.Failed); Show(retryRow, state == TerminalListState.Failed);
        Show(pickerRow, usable); RefreshPicker();
        Show(missingRow, usable && SavedMissing); missing.Text = AppStrings.MemberFolderView_Render_3(TerminalId);
        Show(manageRow, usable);
    }

    // The choices change only when the list does; the combo is never rebuilt under its own SelectionChanged.
    private void RefreshPicker()
    {
        var options = new List<FormOption> { new("", AppStrings.MemberFolderView_RefreshPicker_1) };
        options.AddRange(terminals.Terminals.Select(terminal => new FormOption(terminal.TerminalId, AppStrings.LatticeWindow_ShowDetail_5(terminal.TerminalId, terminal.Host))));
        if (SavedMissing) options.Add(new(TerminalId, AppStrings.MemberFolderView_RefreshPicker_3(TerminalId)));
        var key = string.Join("|", options.Select(option => option.Id + option.Label));
        updating = true;
        if (key != pickerKey) { pickerKey = key; picker.ItemsSource = options.ToArray(); }
        picker.SelectedValue = TerminalId; updating = false;
    }
}

// S6: pick a folder of the terminal on screen (Mac TerminalFolderPickerSheet). It opens at the terminal user's home and only ever reads; the new-folder row is the one write.
internal sealed class FolderPickerView : Border
{
    private const string Up = "\uE74A";
    private const string Choose = "\uE930";
    private const string Folder = "\uE8B7";
    private const string NewFolder = "\uE8F4";
    private const string Chevron = "\uE76C";
    private static readonly FontFamily Mono = new("Consolas, Yu Gothic UI");
    private readonly TerminalFolderPickerModel model;
    private readonly Action<string> choose;
    private readonly StackPanel body = new() { Margin = new Thickness(20, 4, 20, 28) };
    public TerminalFolderPickerModel Model => model;
    public Button CloseButton { get; }

    public FolderPickerView(TerminalFolderPickerModel model, Action<string> choose, Action close)
    {
        this.model = model; this.choose = choose;
        // The Mac sheet: a 閉じる pill at the left of the title.
        CloseButton = new Button { Content = AppStrings.ApprovalsWindow_NotUsable_1, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(12, 0, 0, 0) };
        CloseButton.SetResourceReference(StyleProperty, "SheetPillButton"); System.Windows.Automation.AutomationProperties.SetName(CloseButton, AppStrings.ApprovalsWindow_NotUsable_1); CloseButton.Click += (_, _) => close();
        var title = Text(AppStrings.MemberFolderView_MemberTerminalSection_6, 15, Ink, FontWeights.SemiBold); title.HorizontalAlignment = HorizontalAlignment.Center; title.VerticalAlignment = VerticalAlignment.Center;
        var header = new Grid { Height = 52, Background = SettingsUi.Canvas }; header.Children.Add(CloseButton); header.Children.Add(title);
        var dock = new DockPanel();
        DockPanel.SetDock(header, Dock.Top); dock.Children.Add(header);
        var line = new Border { Height = 1, Background = Hairline }; DockPanel.SetDock(line, Dock.Top); dock.Children.Add(line);
        dock.Children.Add(new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled });
        Child = dock; Width = 560; MinHeight = 360; MaxHeight = 680; Margin = new Thickness(24); Background = SettingsUi.Canvas; CornerRadius = new CornerRadius(14); ClipToBounds = true;
        HorizontalAlignment = HorizontalAlignment.Center; VerticalAlignment = VerticalAlignment.Center;
        Effect = new System.Windows.Media.Effects.DropShadowEffect { Opacity = .25, BlurRadius = 30, ShadowDepth = 8, Direction = 270 };
        System.Windows.Automation.AutomationProperties.SetName(this, AppStrings.MemberFolderView_MemberTerminalSection_6);
        model.Changed += Render; Render();
    }
    public void Detach() => model.Changed -= Render;

    private void Render()
    {
        body.Children.Clear();
        switch (model.Content)
        {
            case FolderContent.Loading: body.Children.Add(FormSection(null, new GroupCard(Row(Text(AppStrings.FeatureEditor_InitializeAsync_1, 13, Secondary))))); break;
            case FolderContent.Unsupported: body.Children.Add(FormSection(null, new GroupCard(Row(TerminalParts.Calm(TerminalFolderPicker.UnsupportedText))))); break;
            case FolderContent.Failed: body.Children.Add(FormSection(null, Retry(model.FailedText ?? TerminalFolderPicker.ReadFailedText))); break;
            default: Listed(model.Listed!); break;
        }
    }

    private GroupCard Retry(string text) => new(Row(Text(text, 14, Red)), Row(LinkButton(AppStrings.ApprovalsWindow_DeviceStrip_3, () => _ = model.ReloadAsync())));

    private void Listed(TerminalFolders folders)
    {
        var path = folders.Path ?? model.Requested;
        var here = new GroupCard(); var current = Text(path ?? AppStrings.MemberFolderView_Listed_1, 12); current.FontFamily = Mono; here.Add(Row(current));
        if (folders.Parent is { } parent) here.Add(Row(TerminalParts.IconRow(Up, AppStrings.MemberFolderView_Listed_2, Violet, () => _ = model.OpenAsync(parent))));
        body.Children.Add(FormSection(AppStrings.MemberFolderView_Listed_3, here));
        if (folders.Reason is { } reason) { body.Children.Add(FormSection(null, Retry(TerminalFolderPicker.Sentence(reason, folders.Action, model.Os)))); return; }
        if (path is null) return;
        body.Children.Add(FormSection(null, new GroupCard(Row(TerminalParts.IconRow(Choose, AppStrings.MemberFolderView_Listed_4, Violet, () => choose(path))))));
        var list = new GroupCard();
        var entries = folders.Entries ?? [];
        if (entries.Length == 0) list.Add(Row(Text(TerminalFolderPicker.EmptyText, 13, Secondary)));
        foreach (var entry in entries) list.Add(EntryRow(entry));
        if (folders.Truncated == true) list.Add(Row(Text(TerminalFolderPicker.TruncatedText, 12, Secondary)));
        body.Children.Add(FormSection(AppStrings.MemberFolderView_MemberTerminalSection_4, list));
        var (field, box) = Field(AppStrings.MemberFolderView_Listed_6, model.NewName); box.TextChanged += (_, _) => model.NewName = box.Text;
        var form = new GroupCard(Row(field), Row(TerminalParts.IconRow(NewFolder, AppStrings.MemberFolderView_Listed_7, Violet, model.Creating ? null : () => _ = model.CreateFolderAsync())));
        if (model.CreateNote is { } note) form.Add(Row(Text(note, 12, Red)));
        body.Children.Add(FormSection(AppStrings.MemberFolderView_Listed_8, form));
    }

    private UIElement EntryRow(TerminalFolderEntry entry)
    {
        var grid = new Grid(); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(30) }); grid.ColumnDefinitions.Add(new ColumnDefinition()); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(Glyph(Folder, 14, Violet));
        var name = Text(entry.Name, 14, Violet); name.VerticalAlignment = VerticalAlignment.Center; Grid.SetColumn(name, 1); grid.Children.Add(name);
        var chevron = Glyph(Chevron, 12, Secondary); Grid.SetColumn(chevron, 2); grid.Children.Add(chevron);
        return TerminalParts.Clickable(grid, entry.Name, () => _ = model.OpenAsync(entry.Path));
    }
}
