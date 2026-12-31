using System.ComponentModel;
using Avalonia;
using Avalonia.Animation;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Input.Platform;
using Avalonia.Styling;
using Avalonia.Threading;
using Avalonia.VisualTree;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// One conversation row, built like the Mac MessageRow: a Bot-to-bot capsule, a request card, or a bubble with its time line.
public sealed class MessageCard : ContentControl
{
    private readonly MessageItem item;
    private readonly LinuxWorkspace workspace;
    private TimelineMessage Message => item.Message;
    private string? messageId;
    private ScrollViewer? anchors;
    private Grid? layout;
    private AvatarTile? avatar;
    private Button? avatarButton;
    private readonly Action<ConversationEntry>? openMember;
    private StackPanel? headRow;
    private Grid? avatarHead;
    private MarkdownView? lead;
    private TextBlock? stackName;
    private RemoteImages? stackImages;
    private StackPanel? stack;
    private TextBlock? heading;
    private StackPanel? sendLines;
    private MarkdownView? body;
    private RemoteImages? images;
    private StackPanel? imagePlaceholder;
    private TextBlock? imageLabel;
    // Reply (conversation reply.md): the quote above the text (tap = jump), the reply icon of the action row under the bubble and the right-click menu.
    private Button? quoteButton;
    private TextBlock? quoteName, quoteText, quoteNote;
    private readonly Button replyButton = ActionButton(Icons.Reply, LinuxStrings.MessageCard_replyButton_1);
    // Forward (conversation forward.md): the forward icon next to reply, and the mark / quoted content of a forwarded or shared row.
    private readonly Button forwardButton = ActionButton(Icons.Export, LinuxStrings.MessageCard_forwardButton_1);
    private readonly Button copyButton = ActionButton(Icons.Copy, LinuxStrings.MessageCard_copyButton_1);
    // Owner 11/17 (a304): three small always-visible icons under the bubble, at its bottom right, the same on every platform.
    private readonly StackPanel actions = new() { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
    private TextBlock? originMark;
    private Border? contentBorder;
    private MarkdownView? contentBody;
    private CancellationTokenSource? flash;
    public string? MessageId => messageId;
    private TextBlock? peerLabel, peerSummary;
    private SecretCard? secret;
    private QuestionCard? question;
    private MachineRequestCard? machineCard;
    private MachineEntry? machineLine;
    private SelectableTextBlock? machineWords;
    private Border? bubble;
    private Color? painted;
    private readonly TextBlock delivery = new() { FontSize = 14, Foreground = BellTheme.Muted, VerticalAlignment = VerticalAlignment.Center };
    // Mac MessageRow time line: HStack(spacing 6) { ForkSeatBadge, time and status }, padded 5 on both sides.
    private readonly Border forkBadge = ForkBadge();
    private readonly StackPanel timeLine = new() { Orientation = Orientation.Horizontal, Margin = new Thickness(5, 0, 5, 0) };
    private Grid? actionRow;
    private bool entered, speaking;
    private static Button ActionButton(string icon, string name)
    {
        var button = new Button { Classes = { "plain" }, Content = Icons.Draw(icon, 16, BellTheme.Muted, thickness: 1.8), Width = 28, Height = 24, Background = Brushes.Transparent, Padding = default, HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center };
        AutomationProperties.SetName(button, name); return button;
    }
    // What Workspace.Opening was when this card loaded (the staggered opening or the short arrival animation).
    internal bool? EnteredAsOpening { get; private set; }

    // 「分身」: a violet capsule with the branch mark (Mac ForkSeatBadge, arrow.triangle.branch). The screen reader reads the text 「分身」.
    private static Border ForkBadge()
    {
        var label = new TextBlock { Text = LinuxStrings.MessageCard_ForkBadge_1, FontSize = 14, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Violet, VerticalAlignment = VerticalAlignment.Center };
        return new Border
        {
            Background = new SolidColorBrush(Color.FromArgb(191, 0xE8, 0xE0, 0xFF)), CornerRadius = new CornerRadius(99), Padding = new Thickness(8, 2, 8, 2), Margin = new Thickness(0, 0, 6, 0),
            Child = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5, Children = { Icons.Draw(Icons.Branch, 14, BellTheme.Violet, thickness: 2), label } }
        };
    }

    public MessageCard(MessageItem item, LinuxWorkspace workspace, Action<ConversationEntry>? openMember = null)
    {
        this.item = item; this.workspace = workspace;
        this.openMember = openMember;
        Padding = default; Margin = new Thickness(0, 0, 0, 17);
        timeLine.Children.Add(forkBadge); timeLine.Children.Add(delivery);
        actions.Children.Add(replyButton); actions.Children.Add(forwardButton); actions.Children.Add(copyButton);
        replyButton.Click += (_, _) => workspace.StartQuote(Message);
        forwardButton.Click += (_, _) => this.FindAncestorOfType<IMessageHost>()?.ShowForwardSheet(Message);
        copyButton.Click += async (_, _) =>
        {
            if (CopyText(Message) is not { Length: > 0 } text || TopLevel.GetTopLevel(this)?.Clipboard is not { } clipboard) return;
            await clipboard.SetTextAsync(text);
            copyButton.Content = Icons.Draw(Icons.Check, 16, BellTheme.Violet, thickness: 2); await Task.Delay(1200); copyButton.Content = Icons.Draw(Icons.Copy, 16, BellTheme.Muted, thickness: 1.8);
        };
        Loaded += (_, _) =>
        {
            if (entered) return;
            entered = true; EnteredAsOpening = workspace.Opening; MessageEntrance.Play(this, workspace.Messages.Count - 1 - Math.Max(0, workspace.Messages.IndexOf(item)), workspace.Opening);
        };
        Render();
    }
    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e)
    {
        base.OnAttachedToVisualTree(e);
        // a471-scroll-jump: the scroll view keeps the row being looked at in place when a row above it changes height (an image that loaded, a fold that opened).
        anchors = this.FindAncestorOfType<ScrollViewer>(); anchors?.RegisterAnchorCandidate(this);
        item.PropertyChanged += ItemChanged; workspace.PropertyChanged += WorkspaceChanged; workspace.AccentsChanged += UpdateAccent;
        if (openMember is not null) workspace.RosterChanged += UpdateAvatar;
        Render(); UpdateAccent();
    }
    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e)
    {
        anchors?.UnregisterAnchorCandidate(this); anchors = null;
        item.PropertyChanged -= ItemChanged; workspace.PropertyChanged -= WorkspaceChanged; workspace.AccentsChanged -= UpdateAccent;
        workspace.RosterChanged -= UpdateAvatar;
        base.OnDetachedFromVisualTree(e);
    }
    private void ItemChanged(object? sender, PropertyChangedEventArgs args) => Render();
    private void WorkspaceChanged(object? sender, PropertyChangedEventArgs args)
    {
        if (args.PropertyName == nameof(LinuxWorkspace.Selected)) UpdateAccent();
        else if (args.PropertyName == nameof(LinuxWorkspace.ShowSpeakers) && (workspace.SpeakerName(Message) is not null) != speaking) { Render(); UpdateAccent(); }
        else if (args.PropertyName == nameof(LinuxWorkspace.OwnerName) && (Message.ReplyTo?.SenderId == "user" || Message.Origin?.FromId == "user")) Render();
    }
    private void UpdateAccent()
    {
        if (bubble is null || Message is not { } message) return;
        var member = workspace.IsRoom ? workspace.Bots.FirstOrDefault(bot => bot.Id == message.HeaderMember?.Id) : workspace.Selected?.Bot;
        var accent = BellColors.Accent(member?.Id, member?.Color);
        if (painted == accent) return;
        painted = accent;
        bubble.Background = new SolidColorBrush(message.IsOutgoing ? Colors.White : Color.FromArgb(46, accent.R, accent.G, accent.B));
        bubble.BorderBrush = new SolidColorBrush(message.IsOutgoing ? Color.FromRgb(229, 227, 240) : Color.FromArgb(90, accent.R, accent.G, accent.B));
        var text = new SolidColorBrush(BellColors.Readable(accent));
        heading!.Foreground = message.IsOutgoing ? BellTheme.Muted : text; stackName!.Foreground = text;
    }
    private void Render()
    {
        var message = Message;
        // a471-tune-answer: the words row of a seat's turn is a bubble only when the body marked it (bubble), else one plain written line; the mark arrives later on the same id.
        var plain = message.MachineEvent is { View: "words", Bubble: false } && !MachineEntry.IsEntry(message.MachineEvent) && !MachineRequestCard.IsCard(message.MachineEvent);
        var spoken = workspace.SpeakerName(message) is not null; // clone-chat.md: a 1-on-1 row gets the room's speaker header while clones are shown
        if (messageId != message.Id || plain != (machineWords is not null) || spoken != speaking)
        {
            speaking = spoken; messageId = message.Id; layout = null; machineWords = null;
            if (message.Kind == "peer") BuildPeer(message);
            else if (message.MachineEvent is { } card && MachineRequestCard.IsCard(card)) BuildMachineCard();
            else if (message.MachineEvent is { } line && MachineEntry.IsEntry(line)) { machineLine = new MachineEntry(workspace); Content = machineLine; }
            else if (plain) { machineWords = new SelectableTextBlock { FontSize = 15, Foreground = BellTheme.Ink, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(5, 2) }; Content = new CappedRow { Child = machineWords, HorizontalAlignment = HorizontalAlignment.Left }; }
            else if (message.SecretRequest is not null || message.OwnerQuestion is not null) BuildRequest(message);
            else BuildRow(message);
        }
        if (layout is not null) UpdateRow(message);
        else if (machineCard is not null) { machineCard.BotId = message.HeaderMember?.Id ?? (workspace.Selected is { Target: { IsRoom: false, Id: var selectedId } } ? selectedId : null); machineCard.Update(message.MachineEvent!, MachineName(message)); }
        else if (machineLine is not null) machineLine.Update(message);
        else if (machineWords is not null) machineWords.Text = message.MachineEvent!.Text;
        else if (secret is not null || question is not null) UpdateRequest(message);
        else if (peerLabel is not null) peerLabel.Text = Timeline.PeerRoute(message, message.Bot?.Name ?? workspace.Selected?.Bot?.Name ?? LinuxStrings.MemberEditors_Build_9, workspace.PeerName(message) ?? LinuxStrings.MemberEditors_Build_9);
        if (peerSummary is not null) ShowPeerSummary(message);
    }
    private void ShowPeerSummary(TimelineMessage message) { peerSummary!.Text = message.RequestSummary; peerSummary.IsVisible = !string.IsNullOrWhiteSpace(message.RequestSummary); }

    // "<sender> → <recipient> ›": the message itself opens in the 「メンバー間の連絡」 sheet.
    private void BuildPeer(TimelineMessage message)
    {
        var label = new TextBlock { FontSize = 14, Foreground = BellTheme.Muted, VerticalAlignment = VerticalAlignment.Center, Text = Timeline.PeerRoute(message, message.Bot?.Name ?? workspace.Selected?.Bot?.Name ?? LinuxStrings.MemberEditors_Build_9, workspace.PeerName(message) ?? LinuxStrings.MemberEditors_Build_9) };
        var capsule = new Border
        {
            Background = new SolidColorBrush(Color.FromArgb(191, 255, 255, 255)), CornerRadius = new CornerRadius(99), Padding = new Thickness(15, 9, 15, 9),
            Child = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { label, Icons.Draw(Icons.ChevronRight, 10, BellTheme.Muted, thickness: 2.4) } }
        };
        var button = new Button { Classes = { "plain" }, Content = capsule, Background = Brushes.Transparent, Padding = default, Margin = default, CornerRadius = new CornerRadius(99), HorizontalAlignment = HorizontalAlignment.Center };
        AutomationProperties.SetName(button, label.Text);
        button.Click += (_, _) => this.FindAncestorOfType<IMessageHost>()?.ShowPeerSheet(Message);
        peerSummary = new TextBlock { FontSize = 13, Foreground = BellTheme.Muted, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 4, 0, 0) }; ShowPeerSummary(message);
        Content = new StackPanel { Children = { button, peerSummary } }; peerLabel = label;
    }

    // A machine seat's question or approval (machine-stream.md): the same white card as an owner question, drawn from the entry.
    private void BuildMachineCard()
    {
        var card = new Border { Background = new SolidColorBrush(Color.FromArgb(230, 255, 255, 255)), CornerRadius = new CornerRadius(20), BorderBrush = new SolidColorBrush(Color.FromArgb(51, 97, 71, 212)), BorderThickness = new Thickness(1), Padding = new Thickness(20) };
        machineCard = new MachineRequestCard(workspace, workspace.Title); card.Child = machineCard;
        Content = new CappedRow { Child = card, HorizontalAlignment = HorizontalAlignment.Left };
    }
    private string MachineName(TimelineMessage message) => message.Sender?.Title ?? workspace.Title;

    private void BuildRequest(TimelineMessage message)
    {
        var card = new Border { Background = new SolidColorBrush(Color.FromArgb(230, 255, 255, 255)), CornerRadius = new CornerRadius(20), BorderBrush = new SolidColorBrush(Color.FromArgb(51, 97, 71, 212)), BorderThickness = new Thickness(1), Padding = new Thickness(20) };
        if (message.SecretRequest is not null) { secret = new SecretCard(workspace, workspace.Title); card.Child = secret; }
        else { question = new QuestionCard(workspace, workspace.Title); card.Child = question; }
        Content = new CappedRow { Child = card, HorizontalAlignment = HorizontalAlignment.Left };
    }
    private void UpdateRequest(TimelineMessage message)
    {
        if (message.SecretRequest is { } request) secret?.Update(request, BotName(request.BotId, message));
        if (message.OwnerQuestion is { } ownerQuestion) question?.Update(ownerQuestion, BotName(ownerQuestion.BotId, message));
    }
    // Mac cards name the asking bot by its id, not by who the timeline says sent it.
    private string BotName(string? botId, TimelineMessage message) => workspace.Bots.FirstOrDefault(bot => bot.Id == botId)?.Name ?? message.Sender?.Title ?? workspace.Title;

    // What the copy icon puts on the clipboard: the whole text of a thinking row (its message is only the one-line summary), else the row's quote text.
    private static string CopyText(TimelineMessage message) => Timeline.IsThinkingBubble(message) ? message.MachineEvent!.Text : message.QuoteText;

    private void BuildRow(TimelineMessage message)
    {
        var outgoing = message.IsOutgoing;
        stackName = new TextBlock { FontSize = 14, FontWeight = FontWeight.Bold, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left };
        stackImages = new RemoteImages(workspace) { Margin = new Thickness(0, 0, 0, 8) };
        heading = new TextBlock { FontSize = 14, FontWeight = FontWeight.Bold };
        images = new RemoteImages(workspace);
        imageLabel = new TextBlock { FontSize = 15, VerticalAlignment = VerticalAlignment.Center };
        imagePlaceholder = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 7, Children = { Icons.Draw(Icons.Image, 16, Brushes.SlateGray, thickness: 1.6), imageLabel } };
        body = new MarkdownView { FontSize = 18 };
        quoteName = new TextBlock { FontSize = 13, FontWeight = FontWeight.Bold, Foreground = BellTheme.Violet, TextTrimming = TextTrimming.CharacterEllipsis };
        quoteText = new TextBlock { FontSize = 14, FontWeight = FontWeight.Normal, Foreground = BellTheme.Muted, TextWrapping = TextWrapping.Wrap, MaxLines = 2, TextTrimming = TextTrimming.CharacterEllipsis };
        quoteNote = new TextBlock { FontSize = 13, FontWeight = FontWeight.Normal, Foreground = BellTheme.Muted, Margin = new Thickness(0, 3, 0, 0) };
        // Opaque (the Violet tint over white), so the text keeps 4.5:1 whatever colour the bubble has.
        var quoteBox = new Border { BorderBrush = BellTheme.Violet, BorderThickness = new Thickness(3, 0, 0, 0), Background = new SolidColorBrush(Color.FromRgb(0xE6, 0xE2, 0xF8)), Padding = new Thickness(10, 6), Child = new StackPanel { Children = { quoteName, quoteText, quoteNote } } };
        quoteButton = new Button { Classes = { "plain" }, Content = quoteBox, Background = Brushes.Transparent, Padding = default, HorizontalContentAlignment = HorizontalAlignment.Stretch, HorizontalAlignment = HorizontalAlignment.Stretch };
        quoteButton.Click += (_, _) => { if (Message.ReplyTo is { Available: true } quote) _ = workspace.JumpToAsync(quote); };
        // 引用して返信: only the selected part of this message's text is quoted (reply.md "Quoting a selected part"). The shown text is rendered markup, so no raw offset is known and none is sent.
        body.Menu = ReplyMenu;
        originMark = new TextBlock { FontSize = 13, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Muted, TextTrimming = TextTrimming.CharacterEllipsis };
        contentBody = new MarkdownView { FontSize = 16 };
        contentBorder = new Border { BorderBrush = BellTheme.Muted, BorderThickness = new Thickness(3, 0, 0, 0), Padding = new Thickness(12, 2, 0, 0), Child = contentBody };
        stack = new StackPanel { Children = { quoteButton, originMark, heading, images, imagePlaceholder, body, contentBorder } };
        bubble = new Border { Child = stack, Padding = new Thickness(13, 12, 13, 12), CornerRadius = new CornerRadius(21), BorderThickness = new Thickness(1) };
        painted = null;
        timeLine.HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left;
        actionRow?.Children.Clear();
        // The time stays at the sender's side; the icons sit at the right end, under the bubble's bottom right.
        actionRow = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), Children = { timeLine, actions } }; Grid.SetColumn(actions, 1);
        // A room's incoming row carries its sender avatar at the top left of the bubble (below); the free opposite side is kept short.
        avatar = (workspace.IsRoom || speaking) && !outgoing ? new AvatarTile { Width = 44, Height = 44, CornerFactor = .25, Workspace = workspace } : null;
        headRow = new StackPanel { Margin = new Thickness(0, 0, 0, 5), HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left };
        if (avatar is null) headRow.Children.Add(stackName);
        else
        {
            avatarButton = new Button { Classes = { "plain" }, Content = avatar, Padding = default, Background = Brushes.Transparent, Margin = new Thickness(0, 0, 10, 0), VerticalAlignment = VerticalAlignment.Top };
            AutomationProperties.SetAutomationId(avatarButton, "room-member-avatar");
            avatarButton.Click += (_, _) =>
            {
                if (workspace.IsRoom && !Message.IsOutgoing && Message.HeaderMember is { } sender && workspace.MemberEntry(sender.Id) is { } entry)
                    openMember?.Invoke(entry);
            };
            // Room member card (Owner GO, option A'): the avatar at the top left of the bubble, the name at the top of a 44-high column and the first paragraph flush to its bottom edge; the rest runs under it at full width.
            stackName.FontSize = 16.5; stackName.VerticalAlignment = VerticalAlignment.Top;
            lead = new MarkdownView { FontSize = 18, VerticalAlignment = VerticalAlignment.Bottom, Menu = ReplyMenu };
            var words = new Grid { RowDefinitions = new RowDefinitions("Auto,*"), MinHeight = 44, Children = { stackName, lead } }; Grid.SetRow(lead, 1);
            avatarHead = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*"), Children = { avatarButton, words } }; Grid.SetColumn(words, 1);
            stack.Children.Insert(0, avatarHead);
        }
        sendLines = new StackPanel { Margin = new Thickness(5, 3, 5, 0) };
        var column = new StackPanel { Children = { headRow, stackImages, bubble, sendLines, actionRow } };
        var spacer = OperatingSystem.IsAndroid() ? 14 : 24;
        layout = new Grid { Margin = outgoing ? new Thickness(spacer, 0, 0, 0) : new Thickness(0, 0, spacer, 0) };
        layout.Children.Add(column);
        Content = new CappedRow { Child = layout, HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left }; // fills the width like a Mac bubble, up to a cap, at the sender's side
    }

    private string? Selected => body?.SelectedText is { Length: > 0 } picked ? picked : lead?.SelectedText;

    private MenuFlyout ReplyMenu()
    {
        var part = new MenuItem { Header = LinuxStrings.MessageCard_ReplyMenu_1 }; var whole = new MenuItem { Header = LinuxStrings.MessageCard_ReplyMenu_2 }; var copy = new MenuItem { Header = LinuxStrings.MessageCard_ReplyMenu_3 };
        part.Click += (_, _) => { if (Selected is { Length: > 0 } text) workspace.StartQuote(Message, new QuoteSelection(text)); };
        whole.Click += (_, _) => workspace.StartQuote(Message);
        copy.Click += async (_, _) => { if (Selected is { Length: > 0 } text && TopLevel.GetTopLevel(this)?.Clipboard is { } clipboard) await clipboard.SetTextAsync(text); };
        var forward = new MenuItem { Header = LinuxStrings.ForwardViews_Forward_4 }; forward.Click += (_, _) => this.FindAncestorOfType<IMessageHost>()?.ShowForwardSheet(Message);
        var flyout = new MenuFlyout { Items = { part, whole, forward, copy } };
        flyout.Opening += (_, _) => { forward.IsEnabled = Timeline.IsForwardable(Message); whole.IsEnabled = Timeline.IsQuotable(Message); var selected = !string.IsNullOrWhiteSpace(Selected); part.IsEnabled = whole.IsEnabled && selected; copy.IsEnabled = selected; };
        return flyout;
    }

    // The jump target is pulsed so the eye finds it, and the quoted part is painted for a moment when it can be found in the shown text.
    public void Flash(ReplyReference? quote = null)
    {
        flash?.Cancel(); body?.ClearHighlight(); lead?.ClearHighlight(); flash = new CancellationTokenSource(); var token = flash.Token;
        var pulse = new Animation { Duration = TimeSpan.FromMilliseconds(900), Children = { new KeyFrame { Cue = new Cue(0), Setters = { new Setter(OpacityProperty, .6) } }, new KeyFrame { Cue = new Cue(1), Setters = { new Setter(OpacityProperty, 1.0) } } } };
        _ = pulse.RunAsync(this, token);
        if (quote is not { Available: true, Part: true } || body is null || !(body.Highlight(quote.Text) || lead?.Highlight(quote.Text) == true)) return;
        _ = Task.Delay(TimeSpan.FromSeconds(3), token).ContinueWith(task => { if (!task.IsCanceled) Dispatcher.UIThread.Post(() => { body.ClearHighlight(); lead?.ClearHighlight(); }); });
    }

    private void UpdateAvatar()
    {
        if (layout is null || avatar is null || avatarButton is null) return;
        var sender = Message.HeaderMember;
        var member = sender is null ? (workspace.IsRoom ? null : workspace.Selected) : workspace.MemberEntry(sender.Id);
        var entry = member ?? (sender is null ? null : new ConversationEntry(new(sender.Id, false), workspace.SystemSender(sender.Id) ?? sender.Title, "", DateTimeOffset.MinValue, null, null));
        if (avatar.Entry?.Target != entry?.Target || avatar.Entry?.AvatarUrl != entry?.AvatarUrl || avatar.Entry?.Name != entry?.Name || avatar.Entry?.Bot?.Avatar != entry?.Bot?.Avatar)
            avatar.Entry = entry;
        avatarButton.IsEnabled = !workspace.IsRoom || openMember is not null && member is not null && !Message.IsOutgoing;
        avatarButton.IsHitTestVisible = avatarButton.Focusable = workspace.IsRoom; // a 1-on-1 header avatar is not a button, and must not look disabled
        AutomationProperties.SetName(avatarButton, entry?.Name ?? "");
    }

    private void UpdateRow(TimelineMessage message)
    {
        var outgoing = message.IsOutgoing; var urls = message.DisplayedImageUrls; var isRoom = workspace.IsRoom;
        var title = message.HeaderMember is { } header ? workspace.SystemSender(header.Id) ?? header.Title : null;
        var senderName = message.Kind == "peer" ? workspace.PeerName(message) : !isRoom ? workspace.SpeakerName(message) : message.HeaderMember is not { } who ? null
            : outgoing ? ReplyTarget.RoomRowTo(message.ToSeat is { IsClone: true } to ? CloneChat.Name(workspace.MemberEntry(who.Id)?.Bot?.Name ?? title!, to.Number) : title!)
            : message.FromSeat?.IsClone == true ? workspace.CloneSender(message) ?? title : workspace.MemberEntry(who.Id)?.Bot?.RoomHeader ?? title;
        // rooms.md 一回の送信は一行: a folded room row names every recipient and says under the bubble who was not reached.
        var send = Timeline.RoomSend(message);
        if (send is not null) senderName = send.Recipients;
        var hasStack = urls.Length > 1;
        // A forwarded or shared row: the Owner's comment in the bubble's own text, the content as a quoted block (forward.md "History").
        var origin = message.Origin is { Kind.Length: > 0 } known ? known : null;
        var (text, content) = origin is null ? (message.MachineEvent is { Text.Length: > 0 } machine ? machine.Text : message.Message ?? "", "") : Timeline.OriginParts(message);
        var quote = message.ReplyTo;
        var hasBubble = !hasStack || text.Length != 0 || content.Length != 0 || quote is not null || origin is not null;
        UpdateAvatar();
        var inlineName = avatar is not null; // the avatar row shows the name for every incoming room row
        stackName!.Text = senderName ?? ""; stackName.IsVisible = (hasStack || inlineName) && !string.IsNullOrEmpty(senderName); headRow!.IsVisible = avatar is null && stackName.IsVisible;
        stackImages!.Update(hasStack ? urls : [], outgoing); stackImages.IsVisible = hasStack;
        bubble!.IsVisible = hasBubble || avatar is not null;
        heading!.Text = senderName ?? ""; heading.IsVisible = !hasStack && !inlineName && !string.IsNullOrEmpty(senderName);
        UpdateAccent();
        stackName.TextWrapping = heading.TextWrapping = send is null ? TextWrapping.NoWrap : TextWrapping.Wrap;
        stackName.TextTrimming = send is null ? TextTrimming.CharacterEllipsis : TextTrimming.None;
        sendLines!.Children.Clear();
        foreach (var line in send?.Lines ?? [])
            sendLines.Children.Add(new TextBlock { Text = line.Text, FontSize = 12.5, Foreground = line.Danger ? BellTheme.Red : BellTheme.Muted, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Right });
        sendLines.IsVisible = sendLines.Children.Count != 0;
        images!.Update(hasStack ? [] : urls, outgoing); images.IsVisible = urls.Length == 1;
        var count = message.ImageCount ?? 1;
        imageLabel!.Text = count > 1 ? LinuxStrings.ForwardViews_Share_2(count) : LinuxStrings.AvatarEditor_Images_1;
        imagePlaceholder!.IsVisible = message.Image == true && urls.Length == 0;
        // a471-thinking-bubble: a shown thinking row is this bubble with its whole text lighter and slanted (Mac is the reference); copy only, so reply and forward stay on the answer bubbles.
        var thinking = Timeline.IsThinkingBubble(message);
        body!.FontStyle = thinking ? FontStyle.Italic : FontStyle.Normal; body.Foreground = thinking ? BellTheme.Muted : BellTheme.Ink;
        var (leadText, bodyText) = avatar is null ? ("", text) : Timeline.SplitLead(text);
        if (lead is not null) { lead.FontStyle = body.FontStyle; lead.Foreground = body.Foreground; lead.Source = leadText; lead.IsVisible = leadText.Length != 0; }
        try { body!.Source = bodyText; contentBody!.Source = content; }
        catch (NotSupportedException error) { body!.ShowText(error.Message); }
        body!.IsVisible = bodyText.Length != 0;
        contentBorder!.IsVisible = content.Length != 0;
        originMark!.Text = origin is null ? "" : string.Join(" · ", new[] { Timeline.OriginMark(origin), origin.IsForward ? workspace.ForwardedFrom(origin) : null, origin.IsForward && origin.At is { } at ? Timeline.ShortTime(at, DateTimeOffset.Now) : null }.Where(part => !string.IsNullOrEmpty(part)));
        originMark.IsVisible = originMark.Text.Length != 0;
        quoteButton!.IsVisible = quote is not null;
        if (quote is not null)
        {
            // An unavailable original draws only the fixed line and is not tappable (reply.md "Original not available").
            quoteName!.Text = quote.Available ? workspace.QuoteSender(quote) ?? "" : ""; quoteName.IsVisible = quoteName.Text.Length != 0;
            quoteText!.Text = Timeline.QuoteBody(quote);
            quoteNote!.Text = Timeline.QuoteNote(quote) ?? ""; quoteNote.IsVisible = quoteNote.Text.Length != 0;
            quoteButton.IsHitTestVisible = quoteButton.Focusable = quote.Available;
            AutomationProperties.SetName(quoteButton, quote.Available ? LinuxStrings.MessageCard_UpdateRow_3(quoteName.Text, quoteText.Text) : quoteNote.Text.Length == 0 ? Timeline.UnavailableQuote : LinuxStrings.MessageCard_UpdateRow_4(quoteText.Text, Timeline.UnavailableQuote));
        }
        replyButton.IsVisible = Timeline.IsQuotable(message); forwardButton.IsVisible = Timeline.IsForwardable(message); copyButton.IsVisible = (forwardButton.IsVisible || thinking) && !string.IsNullOrEmpty(CopyText(message));
        actions.IsVisible = replyButton.IsVisible || forwardButton.IsVisible || copyButton.IsVisible;
        // VStack(spacing: 8): space only between the parts that are showing.
        var first = true;
        foreach (var part in stack!.Children) { if (!part.IsVisible) continue; part.Margin = new Thickness(0, first ? 0 : 8, 0, 0); first = false; }
        var state = Timeline.DeliveryLabel(message);
        delivery.Text = string.Join(" · ", new[] { Timeline.ShortTime(message.At, DateTimeOffset.Now), state }.Where(part => part.Length != 0));
        delivery.Foreground = state == Timeline.StatusText("failed") ? BellTheme.Red : BellTheme.Muted;
        delivery.IsVisible = delivery.Text.Length != 0;
        // Only a member's own conversation labels fork rows (a room's rows carry no seat).
        var fork = !isRoom && message.IsFork;
        forkBadge.IsVisible = fork;
        timeLine.IsVisible = delivery.Text.Length != 0 || fork;
        actionRow!.IsVisible = timeLine.IsVisible || actions.IsVisible;
        actionRow.Margin = new Thickness(0, hasBubble ? 3 : 0, 0, 0); timeLine.Margin = new Thickness(5, 0, 5, 0); actions.Margin = new Thickness(0, 0, 3, 0);
    }
}
