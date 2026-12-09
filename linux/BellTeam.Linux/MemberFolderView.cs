using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.FormUi;

namespace BellTeam.Linux;

internal sealed class MemberTerminalSection : IDisposable
{
    private readonly TerminalsModel terminals;
    // The member answer carries terminalId (false = this BellTeam predates the member fields).
    private readonly bool memberFieldsAvailable;
    private readonly Action edited;
    private readonly ComboBox picker = Popup(LinuxStrings.MemberFolderView_picker_1, [], "");
    private readonly TextBlock calmText, failure = Text("", 14, Red), missing = Text("", 12, Orange);
    private readonly Border loadingRow, calmRow, failedRow, retryRow, pickerRow, missingRow, manageRow;
    private string pickerKey = "";
    private bool updating;
    public FormGroup Card { get; } = new();
    public string TerminalId { get; private set; }
    internal ComboBox Picker => picker;

    // manage: Mac 「端末を管理」 pushes the terminal list; this editor is its own window, so the main window opens 設定 > 端末 and comes forward.
    public MemberTerminalSection(TerminalsModel terminals, bool memberFieldsAvailable, string terminalId, Action edited, Action manage)
    {
        this.terminals = terminals; this.memberFieldsAvailable = memberFieldsAvailable; this.edited = edited; TerminalId = terminalId;
        loadingRow = Row(Text(LinuxStrings.MemberFolderView_MemberTerminalSection_1, 13, Secondary));
        var calm = (Grid)Calm(""); calmText = (TextBlock)calm.Children[1]; calmRow = Row(calm);
        failedRow = Row(failure); retryRow = Row(LinkButton(LinuxStrings.MemberFolderView_MemberTerminalSection_2, () => _ = terminals.RefreshAsync()));
        pickerRow = Labeled(LinuxStrings.MemberFolderView_picker_1, picker);
        picker.SelectionChanged += (_, _) => Picked();
        missingRow = Row(missing);
        manageRow = Row(IconRow(Icons.Gear, LinuxStrings.MemberFolderView_MemberTerminalSection_10, Violet, manage));
        foreach (var row in new[] { loadingRow, calmRow, failedRow, retryRow, pickerRow, missingRow, manageRow }) Card.Add(row);
        terminals.Changed += RenderOnUi; Render();
    }
    public void Dispose() => terminals.Changed -= RenderOnUi;
    private void RenderOnUi() { if (Avalonia.Threading.Dispatcher.UIThread.CheckAccess()) Render(); else Avalonia.Threading.Dispatcher.UIThread.Post(Render); }

    // Only send the binding when the server exposed the terminal list and member binding.
    public bool BindingAvailable => terminals.State == TerminalListState.Supported && memberFieldsAvailable;
    public string Os => terminals.Find(TerminalId)?.Os ?? TerminalOS.Macos;
    private bool SavedMissing => TerminalId.Length != 0 && terminals.Find(TerminalId) is null;

    private void Picked()
    {
        if (updating || picker.SelectedId() is not { } next || next == TerminalId) return;
        TerminalId = next; edited(); Render();
    }

    private void Show(Border row, bool shown) => Card.SetVisible(row, shown);
    public void Render()
    {
        var state = terminals.State; var usable = BindingAvailable;
        Show(loadingRow, state == TerminalListState.NotLoaded);
        calmText.Text = state == TerminalListState.Unsupported ? LinuxStrings.MemberFolderView_Render_1 : LinuxStrings.MemberFolderView_Render_2;
        Show(calmRow, state == TerminalListState.Unsupported || state == TerminalListState.Supported && !memberFieldsAvailable);
        failure.Text = terminals.FailedMessage ?? ""; Show(failedRow, state == TerminalListState.Failed); Show(retryRow, state == TerminalListState.Failed);
        Show(pickerRow, usable); RefreshPicker();
        Show(missingRow, usable && SavedMissing); missing.Text = LinuxStrings.MemberFolderView_Render_3(TerminalId);
        Show(manageRow, usable);
    }

    // The choices change only when the list does; the combo is never rebuilt under its own SelectionChanged.
    private void RefreshPicker()
    {
        var options = new List<FormOption> { new("", LinuxStrings.MemberFolderView_RefreshPicker_1) };
        options.AddRange(terminals.Terminals.Select(terminal => new FormOption(terminal.TerminalId, LinuxStrings.LatticeWindow_ShowDetail_5(terminal.TerminalId, terminal.Host))));
        if (SavedMissing) options.Add(new(TerminalId, LinuxStrings.MemberFolderView_RefreshPicker_3(TerminalId)));
        var key = string.Join("|", options.Select(option => option.Id + option.Label));
        updating = true;
        if (key != pickerKey) { pickerKey = key; picker.SetOptions(options); }
        picker.SelectId(TerminalId); updating = false;
    }
}

// S6: pick a folder of the terminal on screen (Mac TerminalFolderPickerSheet). It opens at the terminal user's home and only ever reads; the new-folder row is the one write.
internal sealed class FolderPickerView : Border
{
    private readonly TerminalFolderPickerModel model;
    private readonly Action<string> choose;
    private readonly StackPanel body = new() { Margin = new Thickness(20, 4, 20, 28) };
    public TerminalFolderPickerModel Model => model;
    public Button CloseButton { get; }

    public FolderPickerView(TerminalFolderPickerModel model, Action<string> choose, Action close)
    {
        this.model = model; this.choose = choose;
        // The Mac sheet: a 閉じる pill at the left of the title.
        CloseButton = SheetButtons.Pill(LinuxStrings.ApprovalsViews_NotUsable_1); CloseButton.HorizontalAlignment = HorizontalAlignment.Left; CloseButton.Margin = new Thickness(12, 0, 0, 0); CloseButton.Click += (_, _) => close();
        var title = Text(LinuxStrings.MemberFolderView_MemberTerminalSection_6, 15, Ink, FontWeight.SemiBold); title.HorizontalAlignment = HorizontalAlignment.Center; title.VerticalAlignment = VerticalAlignment.Center;
        var header = new Grid { Height = 52, Background = FormCanvas }; header.Children.Add(CloseButton); header.Children.Add(title);
        var dock = new DockPanel();
        DockPanel.SetDock(header, Dock.Top); dock.Children.Add(header);
        var line = new Border { Height = 1, Background = Hairline }; DockPanel.SetDock(line, Dock.Top); dock.Children.Add(line);
        dock.Children.Add(new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled });
        Child = dock; MaxWidth = 560; MaxHeight = 680; Margin = new Thickness(24); Background = FormCanvas; CornerRadius = new CornerRadius(14); ClipToBounds = true;
        HorizontalAlignment = HorizontalAlignment.Stretch; VerticalAlignment = VerticalAlignment.Stretch;
        AutomationProperties.SetName(this, LinuxStrings.MemberFolderView_MemberTerminalSection_6);
        model.Changed += RenderOnUi; Render();
    }
    public void Detach() => model.Changed -= RenderOnUi;
    private void RenderOnUi() { if (Avalonia.Threading.Dispatcher.UIThread.CheckAccess()) Render(); else Avalonia.Threading.Dispatcher.UIThread.Post(Render); }

    private void Render()
    {
        body.Children.Clear();
        switch (model.Content)
        {
            case FolderContent.Loading: body.Children.Add(FormSection(null, new FormGroup(Row(Text(LinuxStrings.FeatureEditor_InitializeAsync_1, 13, Secondary))))); break;
            case FolderContent.Unsupported: body.Children.Add(FormSection(null, new FormGroup(Row(Calm(TerminalFolderPicker.UnsupportedText))))); break;
            case FolderContent.Failed: body.Children.Add(FormSection(null, Retry(model.FailedText ?? TerminalFolderPicker.ReadFailedText))); break;
            default: Listed(model.Listed!); break;
        }
    }

    private FormGroup Retry(string text) => new(Row(Text(text, 14, Red)), Row(LinkButton(LinuxStrings.ApprovalsDeviceStrip_DeviceStrip_3, () => _ = model.ReloadAsync())));

    private void Listed(TerminalFolders folders)
    {
        var path = folders.Path ?? model.Requested;
        var here = new FormGroup(); var current = Text(path ?? LinuxStrings.MemberFolderView_Listed_1, 12); current.FontFamily = BellTheme.Mono; here.Add(Row(current));
        if (folders.Parent is { } parent) here.Add(Row(IconRow(Icons.Send, LinuxStrings.MemberFolderView_Listed_2, Violet, () => _ = model.OpenAsync(parent))));
        body.Children.Add(FormSection(LinuxStrings.MemberFolderView_Listed_3, here));
        if (folders.Reason is { } reason) { body.Children.Add(FormSection(null, Retry(TerminalFolderPicker.Sentence(reason, folders.Action, model.Os)))); return; }
        if (path is null) return;
        body.Children.Add(FormSection(null, new FormGroup(Row(IconRow(InspectorIcons.CheckCircle, LinuxStrings.MemberFolderView_Listed_4, Violet, () => choose(path))))));
        var list = new FormGroup();
        var entries = folders.Entries ?? [];
        if (entries.Length == 0) list.Add(Row(Text(TerminalFolderPicker.EmptyText, 13, Secondary)));
        foreach (var entry in entries) list.Add(EntryRow(entry));
        if (folders.Truncated == true) list.Add(Row(Text(TerminalFolderPicker.TruncatedText, 12, Secondary)));
        body.Children.Add(FormSection(LinuxStrings.MemberFolderView_MemberTerminalSection_4, list));
        var (field, box) = Field(LinuxStrings.MemberFolderView_Listed_6, model.NewName); box.TextChanged += (_, _) => model.NewName = box.Text ?? "";
        var form = new FormGroup(Row(field), Row(IconRow(InspectorIcons.FolderPlus, LinuxStrings.MemberFolderView_Listed_7, Violet, model.Creating ? null : () => _ = model.CreateFolderAsync())));
        if (model.CreateNote is { } note) form.Add(Row(Text(note, 12, Red)));
        body.Children.Add(FormSection(LinuxStrings.MemberFolderView_Listed_8, form));
    }

    private Control EntryRow(TerminalFolderEntry entry)
    {
        var grid = new Grid { ColumnDefinitions = new ColumnDefinitions("30,*,Auto") };
        var folder = Icons.Draw(InspectorIcons.Folder, 16, Violet, thickness: 1.7); folder.HorizontalAlignment = HorizontalAlignment.Left; grid.Children.Add(folder);
        var name = Text(entry.Name, 14, Violet); name.VerticalAlignment = VerticalAlignment.Center; Grid.SetColumn(name, 1); grid.Children.Add(name);
        var chevron = Icons.Draw(Icons.ChevronRight, 12, Secondary, thickness: 2); Grid.SetColumn(chevron, 2); grid.Children.Add(chevron);
        return Clickable(grid, entry.Name, () => _ = model.OpenAsync(entry.Path));
    }
}
