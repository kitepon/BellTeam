namespace BellTeam.Core;

public sealed class ConversationDraft
{
    public string Text { get; set; } = "";
    public string? Error { get; private set; }
    // draft.machine.json: a send of this draft, the reading of files for it, and whether it quotes.
    private readonly StateMachineRunner machine = new(StateMachines.Load("draft"));
    public bool Sending => machine.Value["send"]!.GetValue<string>() == "sending";
    public bool Attaching { get => machine.Value["attach"]!.GetValue<string>() == "attaching"; set => machine.Send(value ? "ATTACH" : "ATTACHED"); }
    public string[] Targets { get; set; } = [];
    // room-v2: default / auto / all; choosing members (Targets) sends as "member" (Workspace.SendMode).
    public string Mode { get; set; } = RoomSendMode.Default;
    // The message picked for the next send (reply.md); sent as reply_to, cleared when the send starts.
    public ReplyReference? Quote { get => quote; set { quote = value; machine.Send(value is null ? "UNQUOTE" : "QUOTE"); } }
    private ReplyReference? quote;
    // The selected text of a part reply (full, for the request; Quote.Text is cut for display).
    public QuoteSelection? Selection { get; set; }
    public List<ImageAttachment> Attachments { get; } = [];
    public bool HasContent => !string.IsNullOrWhiteSpace(Text) || Attachments.Count != 0;
    public string BeginSend() => BeginSendContent().Text;
    public DraftContent BeginSendContent()
    {
        if (Sending || Attaching || !HasContent) throw new InvalidOperationException(CoreStrings.ConversationDraft_BeginSendContent_1);
        var sent = new DraftContent(Text.Trim(), Attachments.ToArray(), Targets.ToArray(), Quote, Selection, Targets.Length != 0 ? RoomSendMode.Member : Mode);
        Text = "";
        Quote = null; Selection = null;
        Attachments.Clear();
        Error = null;
        machine.Send("SEND");
        return sent;
    }
    // A refusal to send (or a failed paste) shown above the input; the next send clears it.
    public void Reject(string error) => Error = error;
    public void CompleteSend() => machine.Send("SENT");
    public void FailSend(string sent, string error)
    {
        Text = string.Join('\n', new[] { sent, Text }.Where(part => part.Length != 0));
        Error = error;
        machine.Send("FAILED");
    }
    public void FailSend(DraftContent sent, string error)
    {
        Attachments.InsertRange(0, sent.Images);
        if (Quote is null) { Quote = sent.Quote; Selection = sent.Selection; }
        FailSend(sent.Text, error);
    }
}

// The composer's reply-target capsule in a room, worded like the Mac targetLabel.
public static class ReplyTarget
{
    public static string Label(string mode, IReadOnlyList<string> selectedNames, string? defaultName)
        => selectedNames.Count == 1 ? CoreStrings.ConversationDraft_Label_3(selectedNames[0])
        : selectedNames.Count > 1 ? CoreStrings.ConversationDraft_Label_4(selectedNames.Count)
        : mode == RoomSendMode.Auto ? CoreStrings.ConversationDraft_Label_1 : mode == RoomSendMode.All ? CoreStrings.ConversationDraft_Label_2
        : defaultName is null ? CoreStrings.ConversationDraft_Label_5 : CoreStrings.ConversationDraft_Label_6(defaultName);
    public static string RoomRowTo(string name) => CoreStrings.Timeline_RoomRowTo_1(name);
}
