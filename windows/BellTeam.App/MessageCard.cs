using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.ComponentModel;
using BellTeam.Core;

namespace BellTeam.App;

// One conversation row, built like the Mac MessageRow: a Bot-to-bot capsule, a request card, or a bubble with its time line.
public sealed class MessageCard : ContentControl
{
    public static readonly DependencyProperty MessageProperty = DependencyProperty.Register(nameof(Message), typeof(TimelineMessage), typeof(MessageCard), new PropertyMetadata(null, Changed));
    public TimelineMessage Message { get => (TimelineMessage)GetValue(MessageProperty); set => SetValue(MessageProperty, value); }
    public static readonly DependencyProperty AuthorProperty = DependencyProperty.Register(nameof(Author), typeof(string), typeof(MessageCard), new PropertyMetadata("", Changed));
    public string Author { get => (string)GetValue(AuthorProperty); set => SetValue(AuthorProperty, value); }
    public static readonly DependencyProperty WorkspaceProperty = DependencyProperty.Register(nameof(Workspace), typeof(Workspace), typeof(MessageCard), new PropertyMetadata(null, Changed));
    public Workspace Workspace { get => (Workspace)GetValue(WorkspaceProperty); set => SetValue(WorkspaceProperty, value); }
    private static readonly FontFamily Icons = new("Segoe Fluent Icons, Segoe MDL2 Assets");
    private static readonly Brush Muted = Frozen(Color.FromRgb(95, 100, 121)), Failed = Frozen(Color.FromRgb(0xB9, 0x1C, 0x1C));
    private static Brush Frozen(Color color) { var brush = new SolidColorBrush(color); brush.Freeze(); return brush; }
    private string? messageId;
    private Grid? layout;
    private AvatarTile? avatar; private FrameworkElement? headRow; private MarkdownView? leadBody;
    private Button? avatarChat;
    private TextBlock? stackName;
    private StackPanel? sendLines;
    private RemoteImages? stackImages;
    private StackPanel? stack;
    private TextBlock? heading;
    private MarkdownView? body;
    private RemoteImages? images;
    private StackPanel? imagePlaceholder;
    private TextBlock? imageLabel;
    // Reply (conversation reply.md): the quote above the text, tap = jump; the reply icon under the bubble and the right-click menu.
    // Opaque (the violet tint over white): the name and text keep 4.5:1 inside a bubble of any member colour.
    private static readonly Brush QuoteSurface = Frozen(Color.FromRgb(0xE6, 0xE2, 0xF8));
    private Button? quoteButton;
    private TextBlock? quoteName, quoteText, quoteNote;
    // Forward (forward.md): the origin mark above a forwarded or shared row, and its content as a quoted block under the Owner's comment.
    private TextBlock? originMark;
    private Border? contentBorder;
    private MarkdownView? contentBody;
    // Bubble actions (a303, the same row on every platform): three small icons at the bubble's bottom right, always visible. Reply and forward act as the right-click menu does; copy puts the message text on the clipboard.
    private readonly Button replyButton = ActionIcon("", AppStrings.MessageCard_replyButton_1, AppStrings.MessageCard_replyButton_2);
    private readonly Button forwardButton = ActionIcon("", AppStrings.ForwardView_SaveLabel_2, AppStrings.MessageCard_forwardButton_2);
    private readonly Button copyButton = ActionIcon("", AppStrings.MessageCard_copyButton_1, AppStrings.MessageCard_copyButton_2);
    private readonly StackPanel actions = new() { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Right };
    private Grid? footer;
    private SecretCard? secret;
    private QuestionCard? question;
    private MachineEntry? machine;
    private Border? bubble;
    private Color? accentShown;
    private readonly TextBlock delivery = new() { FontSize = 14, Foreground = Muted, VerticalAlignment = VerticalAlignment.Center };
    // Mac MessageRow time line: HStack(spacing 6) { ForkSeatBadge, time and status }, padded 5 on both sides.
    private readonly Border forkBadge = ForkBadge();
    private readonly StackPanel timeLine = new() { Orientation = Orientation.Horizontal, Margin = new Thickness(5, 0, 5, 0) };
    private bool entered;
    // 「分身」: a violet capsule with the branch mark (Mac ForkSeatBadge, arrow.triangle.branch). The screen reader reads the text 「分身」.
    private static Border ForkBadge()
    {
        var violet = Frozen(Color.FromRgb(0x61, 0x47, 0xD4));
        var mark = new System.Windows.Shapes.Path { Data = Geometry.Parse("M6,13 L6,7 L1.5,1.5 M6,7 L10.5,1.5"), Stroke = violet, StrokeThickness = 1.6, StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round, StrokeLineJoin = PenLineJoin.Round, Width = 12, Height = 14, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 5, 0) };
        var label = new TextBlock { Text = AppStrings.MessageCard_ForkBadge_1, FontSize = 14, FontWeight = FontWeights.SemiBold, Foreground = violet, VerticalAlignment = VerticalAlignment.Center };
        System.Windows.Automation.AutomationProperties.SetName(label, AppStrings.MessageCard_ForkBadge_1);
        return new Border { Background = Frozen(Color.FromArgb(191, 0xE8, 0xE0, 0xFF)), CornerRadius = new CornerRadius(99), Padding = new Thickness(8, 2, 8, 2), Margin = new Thickness(0, 0, 6, 0), Child = new StackPanel { Orientation = Orientation.Horizontal, Children = { mark, label } } };
    }
    public MessageCard()
    {
        timeLine.Children.Add(forkBadge); timeLine.Children.Add(delivery);
        actions.Children.Add(replyButton); actions.Children.Add(forwardButton); actions.Children.Add(copyButton);
        replyButton.Click += (_, _) => Workspace.StartQuote(Message);
        forwardButton.Click += (_, _) => (Window.GetWindow(this) as MainWindow)?.ShowForwardSheet(Message);
        copyButton.Click += (_, _) => CopyText();
        MemberAccent.Watch(this, UpdateAccent);
        Loaded += (_, _) =>
        {
            if (entered || Workspace is null || DataContext is not MessageItem item) return;
            entered = true; MessageEntrance.Play(this, Workspace.Messages.Count - 1 - Math.Max(0, Workspace.Messages.IndexOf(item)), Workspace.Opening);
        };
    }
    private static Button ActionIcon(string glyph, string tip, string name)
    {
        var button = new Button { Content = Glyph(glyph, 15, Frozen(Color.FromRgb(0x61, 0x47, 0xD4))), ToolTip = tip, Cursor = System.Windows.Input.Cursors.Hand };
        button.SetResourceReference(StyleProperty, "QuietButton"); button.Padding = new Thickness(7, 4, 7, 4); button.Margin = new Thickness(0);
        System.Windows.Automation.AutomationProperties.SetName(button, name);
        return button;
    }
    // The text the row shows (a forwarded row: its comment and the forwarded content). A clipboard another program holds is transient: the icon stays as it was, and the check mark shows only a copy that went through.
    private void CopyText()
    {
        try { Clipboard.SetDataObject(Message.MachineEvent is { } sent && (sent is { View: "words", Bubble: true } || Timeline.IsThinkingBubble(Message)) ? sent.Text : Message.Message ?? "", true); } catch (System.Runtime.InteropServices.ExternalException) { return; }
        var icon = (TextBlock)copyButton.Content; icon.Text = "";
        var timer = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1500) };
        timer.Tick += (_, _) => { timer.Stop(); icon.Text = ""; };
        timer.Start();
    }
    private static void Changed(DependencyObject sender, DependencyPropertyChangedEventArgs args)
    {
        var card = (MessageCard)sender;
        if (args.Property == WorkspaceProperty)
        {
            if (args.OldValue is Workspace previous) WeakEventManager<Workspace, PropertyChangedEventArgs>.RemoveHandler(previous, nameof(BellTeam.App.Workspace.PropertyChanged), card.WorkspaceUpdated);
            if (args.NewValue is Workspace next) WeakEventManager<Workspace, PropertyChangedEventArgs>.AddHandler(next, nameof(BellTeam.App.Workspace.PropertyChanged), card.WorkspaceUpdated);
        }
        card.Render();
    }
    // Whether this card was built with a 1-on-1 speaker header (clone-chat.md).
    private bool speakers;
    private void WorkspaceUpdated(object? sender, PropertyChangedEventArgs args)
    {
        if (args.PropertyName == nameof(BellTeam.App.Workspace.ShowSpeakers)) { if (speakers != Workspace.ShowSpeakers) Render(); return; }
        // A quote or forward of the Owner's own message is named from the profile, which the row itself does not carry.
        if (args.PropertyName == nameof(BellTeam.App.Workspace.OwnerName)) { if (Message?.ReplyTo?.SenderId == "user" || Message?.Origin?.FromId == "user") Render(); return; }
        if (args.PropertyName != nameof(BellTeam.App.Workspace.Selected)) return;
        UpdateAccent();
        if (layout is not null) UpdateAvatar();
    }
    private void UpdateAccent()
    {
        if (bubble is null || Message is not { } message || Workspace is null) return;
        var member = Workspace.IsRoom ? Workspace.Bots.FirstOrDefault(bot => bot.Id == message.HeaderMember?.Id) : Workspace.Selected?.Bot;
        var accent = MemberAccent.Of(member?.Id, member?.Color);
        if (accentShown == accent) return;
        accentShown = accent; var ink = new SolidColorBrush(MemberAccent.Ink(accent));
        bubble.Background = new SolidColorBrush(message.IsOutgoing ? Colors.White : Color.FromArgb(46, accent.R, accent.G, accent.B));
        bubble.BorderBrush = new SolidColorBrush(message.IsOutgoing ? Color.FromRgb(229, 227, 240) : Color.FromArgb(90, accent.R, accent.G, accent.B));
        heading!.Foreground = message.IsOutgoing ? new SolidColorBrush(Color.FromRgb(95, 100, 121)) : ink; stackName!.Foreground = ink;
    }
    private static TextBlock Glyph(string text, double size, Brush brush) => new() { Text = text, FontFamily = Icons, FontSize = size, Foreground = brush, VerticalAlignment = VerticalAlignment.Center };
    private void Render()
    {
        if (Message is not { } original || Workspace is null) return;
        // a471-tune-answer: the last words of a finished turn (the server's bubble mark, never decided here) are an ordinary incoming bubble drawn from the row's text.
        // a471-thinking-bubble: a shown thinking row is the same bubble drawn from its whole text (slanted and lighter, copy only: the gates below read the row as sent).
        var thinking = Timeline.IsThinkingBubble(original);
        var asBubble = thinking || original.MachineEvent is { View: "words", Bubble: true };
        var message = asBubble ? original with { Message = original.MachineEvent!.Text, MachineEvent = null } : original;
        speakers = Workspace.ShowSpeakers;
        var shape = (asBubble ? message.Id + (thinking ? "#thinking" : "#bubble") : message.Id) + (speakers ? "#speaker" : ""); // the mark reaches the same row id later, so the card is built again
        if (messageId != shape)
        {
            messageId = shape; secret = null; question = null; machine = null;
            if (message.Kind == "peer") BuildPeer(message);
            else if (message.MachineEvent is not null) { layout = null; Content = machine = new MachineEntry(Workspace); }
            else if (message.SecretRequest is not null || message.OwnerQuestion is not null) BuildRequest(message);
            else BuildRow(message);
        }
        if (machine is not null) machine.Update(message, BotName(message.Sender?.Id, message));
        else if (layout is not null) UpdateRow(message);
        else if (secret is not null || question is not null) UpdateRequest(message);
        else if (peerLabel is not null) { peerLabel.Text = PeerRoute(message); ShowSummary(message); }
    }

    // "<sender> → <recipient> ›": the message itself opens in the 「メンバー間の連絡」 sheet.
    private void BuildPeer(TimelineMessage message)
    {
        layout = null;
        var label = new TextBlock { FontSize = 14, Foreground = Muted, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 8, 0), Text = PeerRoute(message) };
        peerSummary = new TextBlock { FontSize = 12, Foreground = Muted, Margin = new Thickness(8, 2, 8, 0), TextWrapping = TextWrapping.Wrap, MaxWidth = 420 }; ShowSummary(message);
        var words = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Children = { label, peerSummary } };
        var capsule = new Border { Background = new SolidColorBrush(Color.FromArgb(191, 255, 255, 255)), CornerRadius = new CornerRadius(99), Padding = new Thickness(15, 9, 15, 9), Child = new StackPanel { Orientation = Orientation.Horizontal, Children = { words, Glyph("", 10, Muted) } } };
        var button = new Button { Content = capsule, Padding = new Thickness(0), Margin = new Thickness(0), HorizontalAlignment = HorizontalAlignment.Center, Cursor = System.Windows.Input.Cursors.Hand };
        button.SetResourceReference(StyleProperty, "QuietButton"); button.Padding = new Thickness(0); button.Margin = new Thickness(0);
        System.Windows.Automation.AutomationProperties.SetName(button, label.Text);
        button.Click += (_, _) => (Window.GetWindow(this) as MainWindow)?.ShowPeerSheet(Message);
        Content = button; peerLabel = label;
    }
    private TextBlock? peerLabel, peerSummary;
    private string PeerRoute(TimelineMessage message) => Timeline.PeerRoute(message, message.Bot?.Name ?? Workspace.SelectedBotName ?? Author, Workspace.PeerName(message) ?? AppStrings.MemberEditors_Build_11);
    // N102 `requestSummary`: absent on older rows and servers, then nothing is shown.
    private void ShowSummary(TimelineMessage message) { peerSummary!.Text = message.RequestSummary ?? ""; peerSummary.Visibility = string.IsNullOrWhiteSpace(message.RequestSummary) ? Visibility.Collapsed : Visibility.Visible; }

    private void BuildRequest(TimelineMessage message)
    {
        layout = null;
        var card = new Border { Background = new SolidColorBrush(Color.FromArgb(230, 255, 255, 255)), CornerRadius = new CornerRadius(20), BorderBrush = new SolidColorBrush(Color.FromArgb(51, 97, 71, 212)), BorderThickness = new Thickness(1), Padding = new Thickness(20) };
        if (message.SecretRequest is not null) { secret = new SecretCard(Workspace, Author); card.Child = secret; }
        else { question = new QuestionCard(Workspace, Author); card.Child = question; }
        Content = new CappedRow { Child = card, HorizontalAlignment = HorizontalAlignment.Left };
    }
    private void UpdateRequest(TimelineMessage message)
    {
        if (message.SecretRequest is { } request) secret?.Update(request, BotName(request.BotId, message));
        if (message.OwnerQuestion is { } ownerQuestion) question?.Update(ownerQuestion, BotName(ownerQuestion.BotId, message));
    }
    // Mac cards name the asking bot by its id, not by who the timeline says sent it.
    private string BotName(string? botId, TimelineMessage message) => Workspace.Bots.FirstOrDefault(bot => bot.Id == botId)?.Name ?? message.Sender?.Title ?? Author;

    private void BuildRow(TimelineMessage message)
    {
        var outgoing = message.IsOutgoing;
        stackName = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, FontSize = 14, FontWeight = FontWeights.Bold, Margin = new Thickness(0, 0, 0, 5), HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left };
        stackImages = new RemoteImages(Workspace) { Margin = new Thickness(0, 0, 0, 8) };
        heading = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, FontSize = 14, FontWeight = FontWeights.Bold, VerticalAlignment = VerticalAlignment.Center };
        images = new RemoteImages(Workspace);
        imageLabel = new TextBlock { FontSize = 15, VerticalAlignment = VerticalAlignment.Center };
        imagePlaceholder = new StackPanel { Orientation = Orientation.Horizontal, Children = { Glyph("", 15, Brushes.SlateGray), imageLabel } };
        imageLabel.Margin = new Thickness(7, 0, 0, 0);
        body = new MarkdownView { FontSize = 18 };
        quoteName = new TextBlock { FontSize = 13, FontWeight = FontWeights.Bold, Foreground = Frozen(Color.FromRgb(0x61, 0x47, 0xD4)), TextTrimming = TextTrimming.CharacterEllipsis };
        quoteText = new TextBlock { FontSize = 14, FontWeight = FontWeights.Normal, Foreground = Muted, TextWrapping = TextWrapping.Wrap, MaxHeight = 40, TextTrimming = TextTrimming.CharacterEllipsis };
        quoteNote = new TextBlock { FontSize = 13, FontWeight = FontWeights.Normal, Foreground = Muted, Margin = new Thickness(0, 3, 0, 0) };
        var quoteBox = new Border { BorderBrush = Frozen(Color.FromRgb(0x61, 0x47, 0xD4)), BorderThickness = new Thickness(3, 0, 0, 0), Background = QuoteSurface, Padding = new Thickness(10, 6, 10, 6), Child = new StackPanel { Children = { quoteName, quoteText, quoteNote } } };
        quoteButton = new Button { Content = quoteBox, Padding = new Thickness(0), HorizontalContentAlignment = HorizontalAlignment.Stretch, Cursor = System.Windows.Input.Cursors.Hand };
        quoteButton.SetResourceReference(StyleProperty, "QuietButton"); quoteButton.Padding = new Thickness(0); quoteButton.Margin = new Thickness(0);
        quoteButton.Click += (_, _) => { if (Message.ReplyTo is { Available: true } quote) _ = Workspace.JumpToAsync(quote); };
        var menu = new ContextMenu();
        var reply = new MenuItem { Header = AppStrings.MessageCard_replyButton_1 }; reply.Click += (_, _) => Workspace.StartQuote(Message);
        // 引用して返信: only the selected part of this message's text is quoted (reply.md "Quoting a selected part"). The text is rendered markup, so no raw offset is known and none is sent.
        var part = new MenuItem { Header = AppStrings.MessageCard_BuildRow_2 };
        part.Click += (_, _) => Workspace.StartQuote(Message, new QuoteSelection(body.Selection.Text));
        menu.Items.Add(part); menu.Items.Add(reply); menu.Items.Add(new MenuItem { Header = AppStrings.MessageCard_copyButton_1, Command = System.Windows.Input.ApplicationCommands.Copy, CommandTarget = body });
        menu.Opened += (_, _) => { reply.IsEnabled = Timeline.IsQuotable(Message); part.IsEnabled = reply.IsEnabled && !body.Selection.IsEmpty && !string.IsNullOrWhiteSpace(body.Selection.Text); };
        body.ContextMenu = menu;
        var forward = new MenuItem { Header = AppStrings.ForwardView_SaveLabel_2 }; forward.Click += (_, _) => (Window.GetWindow(this) as MainWindow)?.ShowForwardSheet(Message);
        menu.Items.Insert(2, forward); menu.Opened += (_, _) => forward.IsEnabled = Timeline.IsForwardable(Message);
        originMark = new TextBlock { FontSize = 12, FontWeight = FontWeights.SemiBold, Foreground = Frozen(Color.FromRgb(0x61, 0x47, 0xD4)) };
        contentBody = new MarkdownView { FontSize = 18, Margin = new Thickness(-5, 0, -5, 0), ContextMenu = menu };
        contentBorder = new Border { BorderBrush = Muted, BorderThickness = new Thickness(3, 0, 0, 0), Padding = new Thickness(10, 2, 0, 2), Child = contentBody };
        if ((Workspace.IsRoom || speakers) && !outgoing)
        {
            // Owner 2026-12-07 (card A'): a 44 avatar at the left; beside it the name on top and the first paragraph on the avatar's bottom edge; the rest of the text runs the full card width under this row.
            avatar = new AvatarTile { Width = 44, Height = 44, Margin = new Thickness(0, 0, 10, 0), VerticalAlignment = VerticalAlignment.Top, Workspace = Workspace };
            avatarChat = new Button
            {
                Width = avatar.Width, Height = avatar.Height, Padding = new Thickness(0), Margin = new Thickness(0),
                HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
                Cursor = System.Windows.Input.Cursors.Hand
            };
            avatarChat.SetResourceReference(StyleProperty, "QuietButton");
            avatarChat.Click += async (_, _) =>
            {
                if (AvatarConversation() is { } entry) await Workspace.SelectAsync(entry);
            };
            heading.FontSize = 16.5;
            leadBody = new MarkdownView { FontSize = 18, Margin = new Thickness(-5, 0, -5, 0), VerticalAlignment = VerticalAlignment.Bottom, ContextMenu = new ContextMenu { Items = { new MenuItem { Header = AppStrings.MessageCard_copyButton_1, Command = System.Windows.Input.ApplicationCommands.Copy } } } };
            var side = new Grid { MinHeight = 44 }; side.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); side.RowDefinitions.Add(new RowDefinition());
            Grid.SetRow(leadBody, 1); side.Children.Add(heading); side.Children.Add(leadBody);
            var grid = new Grid(); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); grid.ColumnDefinitions.Add(new ColumnDefinition());
            Grid.SetColumn(side, 1); grid.Children.Add(avatar); grid.Children.Add(avatarChat); grid.Children.Add(side); headRow = grid;
        }
        else { avatar = null; avatarChat = null; leadBody = null; headRow = new Grid { Children = { heading } }; }
        stack = new StackPanel { Children = { quoteButton, originMark, headRow, images, imagePlaceholder, body, contentBorder } };
        bubble = new Border { Child = stack, Padding = new Thickness(14, 12, 14, 12), CornerRadius = new CornerRadius(21), BorderThickness = new Thickness(1) };
        accentShown = null;
        // The time line sits at the sender's side of the bubble, the action icons at its bottom right.
        timeLine.HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left; timeLine.VerticalAlignment = VerticalAlignment.Center;
        if (timeLine.Parent is Panel previousParent) previousParent.Children.Remove(timeLine);
        if (actions.Parent is Panel previousActions) previousActions.Children.Remove(actions);
        footer = new Grid(); footer.ColumnDefinitions.Add(new ColumnDefinition()); footer.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        Grid.SetColumn(timeLine, 0); Grid.SetColumn(actions, 1); footer.Children.Add(timeLine); footer.Children.Add(actions);
        sendLines = new StackPanel { Margin = new Thickness(5, 3, 5, 0) };
        var column = new StackPanel { Children = { stackName, stackImages, bubble, sendLines, footer } };
        // Owner 2026-12-04: the bubble uses the full width; a room's sender avatar sits in the head row inside the bubble, and only a 22 offset marks the opposite side.
        layout = new Grid { Margin = outgoing ? new Thickness(22, 0, 0, 0) : new Thickness(0, 0, 22, 0) };
        layout.Children.Add(column);
        Content = new CappedRow { Child = layout, HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left }; // fills the width like a Mac bubble, up to a cap, at the sender's side
    }

    // The jump target is pulsed so the eye finds it, and the quoted part is painted for a moment when it can be found in the shown text.
    public void Flash(ReplyReference? quote = null)
    {
        BeginAnimation(OpacityProperty, new System.Windows.Media.Animation.DoubleAnimation(0.6, 1, TimeSpan.FromMilliseconds(900)));
        if (quote is not { Available: true, Part: true } || body is null) return;
        // shortcut: the part is found by its first and last line inside single text runs of the rendered text (reply.md: the raw range cannot be mapped); a part that crosses markup is not highlighted, the jump still works.
        var lines = quote.Text.Split('\n').Select(line => line.Trim()).Where(line => line.Length != 0).ToArray();
        if (lines.Length == 0 || Find(body.Document.ContentStart, lines[0]) is not { } first || (lines.Length == 1 ? first : Find(first.End, lines[^1])) is not { } last) return;
        new System.Windows.Documents.TextRange(first.Start, last.End).ApplyPropertyValue(System.Windows.Documents.TextElement.BackgroundProperty, Frozen(Color.FromArgb(150, 0xB9, 0xA6, 0xFF)));
        // Back to the plain rendering after a moment: building the document again also restores any code-span backgrounds the paint covered.
        var timer = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
        timer.Tick += (_, _) => { timer.Stop(); var source = body.Source; body.Source = ""; body.Source = source; };
        timer.Start();
    }
    private static System.Windows.Documents.TextRange? Find(System.Windows.Documents.TextPointer from, string needle)
    {
        for (var at = from; at is not null; at = at.GetNextContextPosition(System.Windows.Documents.LogicalDirection.Forward))
        {
            if (at.GetPointerContext(System.Windows.Documents.LogicalDirection.Forward) != System.Windows.Documents.TextPointerContext.Text) continue;
            var index = at.GetTextInRun(System.Windows.Documents.LogicalDirection.Forward).IndexOf(needle, StringComparison.Ordinal);
            if (index >= 0) return new System.Windows.Documents.TextRange(at.GetPositionAtOffset(index)!, at.GetPositionAtOffset(index + needle.Length)!);
        }
        return null;
    }

    private ConversationEntry? AvatarConversation() =>
        Workspace.IsRoom && Message is { IsOutgoing: false, HeaderMember.Id: { Length: > 0 } id }
            ? Workspace.MemberEntry(id)
            : null;

    private void UpdateAvatar()
    {
        if (avatar is null || avatarChat is null) return;
        var conversation = AvatarConversation();
        var entry = conversation ?? (speakers ? Workspace.Selected : Message?.HeaderMember is { } sender
            ? new ConversationEntry(new(sender.Id, false), Workspace.SystemSender(sender.Id) ?? sender.Title, "", DateTimeOffset.MinValue, null, null)
            : null);
        if (avatar.Entry?.Target != entry?.Target || avatar.Entry?.AvatarUrl != entry?.AvatarUrl ||
            avatar.Entry?.Name != entry?.Name || avatar.Entry?.Bot?.Avatar != entry?.Bot?.Avatar) avatar.Entry = entry;
        avatarChat.Visibility = conversation is null ? Visibility.Collapsed : Visibility.Visible;
        System.Windows.Automation.AutomationProperties.SetName(avatarChat, conversation?.Name ?? "");
    }

    private void UpdateRow(TimelineMessage message)
    {
        var outgoing = message.IsOutgoing; var urls = message.DisplayedImageUrls; var isRoom = Workspace.IsRoom;
        var senderName = message.Kind == "peer" ? Workspace.PeerName(message) : isRoom && message.HeaderMember is { } who ? outgoing ? ReplyTarget.RoomRowTo(who.Title) : Workspace.CloneSender(message) ?? Workspace.SystemSender(who.Id) ?? who.Title : Workspace.SpeakerName(message);
        // An Owner row to a clone names the clone.
        if (isRoom && outgoing && message.ToSeat is { IsClone: true } to && Workspace.Bots.FirstOrDefault(bot => bot.Id == message.HeaderMember?.Id) is { } target) senderName = ReplyTarget.RoomRowTo(CloneChat.Name(target.Name, to.Number));
        // A room bubble from a member also names their 担当; a peer row's member is its sender, not the room row's owner.
        if (isRoom && !outgoing && message.FromSeat?.IsClone != true && Workspace.Bots.FirstOrDefault(bot => bot.Id == (message.Kind == "peer" ? message.Sender?.Id : message.HeaderMember?.Id)) is { } member) senderName = member.RoomHeader;
        // A folded room send (rooms.md 一回の送信は一行): every recipient in the name line, the unreached ones under the bubble.
        var send = Timeline.RoomSend(message);
        if (send is not null) senderName = send.Recipients;
        sendLines!.Children.Clear(); sendLines.Visibility = send is { Lines.Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        foreach (var line in send?.Lines ?? [])
            sendLines.Children.Add(new TextBlock { Text = line.Text, FontSize = 12.5, Foreground = line.Danger ? Failed : Muted, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Right, HorizontalAlignment = HorizontalAlignment.Right });
        var hasStack = urls.Length > 1;
        var text = message.Message ?? "";
        var quote = message.ReplyTo;
        var hasBubble = !hasStack || text.Length != 0 || quote is not null;
        UpdateAvatar();
        stackName!.Text = senderName ?? ""; stackName.Visibility = hasStack && !string.IsNullOrEmpty(senderName) ? Visibility.Visible : Visibility.Collapsed;
        stackImages!.Update(hasStack ? urls : [], outgoing); stackImages.Visibility = hasStack ? Visibility.Visible : Visibility.Collapsed;
        bubble!.Visibility = hasBubble ? Visibility.Visible : Visibility.Collapsed;
        heading!.Text = senderName ?? ""; heading.Visibility = headRow!.Visibility = !hasStack && !string.IsNullOrEmpty(senderName) ? Visibility.Visible : Visibility.Collapsed;
        heading.TextWrapping = stackName.TextWrapping = send is null ? TextWrapping.NoWrap : TextWrapping.Wrap;
        UpdateAccent();
        images!.Update(hasStack ? [] : urls, outgoing); images.Visibility = urls.Length == 1 ? Visibility.Visible : Visibility.Collapsed;
        var count = message.ImageCount ?? 1;
        imageLabel!.Text = count > 1 ? AppStrings.MessageCard_UpdateRow_1(count) : AppStrings.MemberEditors_Build_12;
        imagePlaceholder!.Visibility = message.Image == true && urls.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        // A forwarded or shared row: the Owner's comment in the bubble's own text, the content as a quoted block (forward.md "History").
        var origin = message.Origin is { Kind.Length: > 0 } known ? known : null;
        var (comment, content) = origin is null ? (text, "") : Timeline.OriginParts(message);
        var (lead, rest) = leadBody is not null && !hasStack && !string.IsNullOrEmpty(senderName) ? Timeline.SplitLead(comment) : ("", comment);
        try { if (leadBody is not null) leadBody.Source = lead; body!.Source = rest; contentBody!.Source = content; }
        catch (NotSupportedException error) { body!.Document = new System.Windows.Documents.FlowDocument(new System.Windows.Documents.Paragraph(new System.Windows.Documents.Run(UserError.Text(error)))); }
        if (Timeline.IsThinkingBubble(Message)) { foreach (var part in new[] { body, leadBody }) if (part is not null) { part.Document.FontStyle = FontStyles.Italic; part.Document.Foreground = Muted; } } // every Source change builds a new document, so the style is set after it
        if (leadBody is not null) leadBody.Visibility = lead.Length != 0 ? Visibility.Visible : Visibility.Collapsed;
        body!.Visibility = rest.Length != 0 ? Visibility.Visible : Visibility.Collapsed;
        contentBorder!.Visibility = content.Length != 0 ? Visibility.Visible : Visibility.Collapsed;
        originMark!.Text = origin is null ? "" : string.Join(" · ", new[] { Timeline.OriginMark(origin), origin.IsForward ? Workspace.ForwardedFrom(origin) : null, origin.IsForward && origin.At is { } at ? Timeline.ShortTime(at, DateTimeOffset.Now) : null }.Where(part => !string.IsNullOrEmpty(part)));
        originMark.Visibility = originMark.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        quoteButton!.Visibility = quote is null ? Visibility.Collapsed : Visibility.Visible;
        if (quote is not null)
        {
            // An unavailable original draws only the fixed line and is not tappable (reply.md "Original not available").
            quoteName!.Text = quote.Available ? Workspace.QuoteSender(quote) ?? "" : ""; quoteName.Visibility = quoteName.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            quoteText!.Text = Timeline.QuoteBody(quote);
            quoteNote!.Text = Timeline.QuoteNote(quote) ?? ""; quoteNote.Visibility = quoteNote.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            quoteButton.IsHitTestVisible = quoteButton.Focusable = quote.Available;
            System.Windows.Automation.AutomationProperties.SetName(quoteButton, quote.Available ? AppStrings.MessageCard_UpdateRow_3(quoteName.Text, quoteText.Text) : quoteNote.Text.Length == 0 ? Timeline.UnavailableQuote : AppStrings.MessageCard_UpdateRow_4(quoteText.Text, Timeline.UnavailableQuote));
        }
        // The gate reads the row as sent (a marked answer is drawn from a copy without its machine_event).
        replyButton.Visibility = Timeline.IsQuotable(Message) ? Visibility.Visible : Visibility.Collapsed;
        forwardButton.Visibility = Timeline.IsForwardable(Message) ? Visibility.Visible : Visibility.Collapsed;
        copyButton.Visibility = string.IsNullOrEmpty(message.Message) ? Visibility.Collapsed : Visibility.Visible;
        // VStack(spacing: 8): space only between the parts that are showing.
        var first = true;
        foreach (UIElement part in stack!.Children) { if (part.Visibility == Visibility.Collapsed) continue; ((FrameworkElement)part).Margin = new Thickness(part == body ? -5 : 0, first ? 0 : 8, part == body ? -5 : 0, 0); first = false; } // the rich text box insets its text by 5
        var state = Timeline.DeliveryLabel(message);
        delivery.Text = string.Join(" · ", new[] { Timeline.ShortTime(message.At, DateTimeOffset.Now), state }.Where(part => part.Length != 0));
        delivery.Foreground = state == CoreStrings.Timeline_StatusText_7 ? Failed : Muted;
        delivery.Visibility = delivery.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        // Only a member's own conversation labels fork rows (a room's rows carry no seat).
        var fork = !isRoom && message.IsFork;
        forkBadge.Visibility = fork ? Visibility.Visible : Visibility.Collapsed;
        timeLine.Visibility = delivery.Text.Length == 0 && !fork ? Visibility.Collapsed : Visibility.Visible;
        var anyAction = actions.Children.Cast<UIElement>().Any(button => button.Visibility == Visibility.Visible);
        actions.Visibility = anyAction ? Visibility.Visible : Visibility.Collapsed;
        footer!.Visibility = timeLine.Visibility == Visibility.Visible || anyAction ? Visibility.Visible : Visibility.Collapsed;
        timeLine.Margin = new Thickness(5, 0, 5, 0); footer.Margin = new Thickness(0, hasBubble ? 3 : 0, 0, 0);
    }
}
