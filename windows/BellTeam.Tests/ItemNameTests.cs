using System.Windows.Automation.Peers;
using System.Windows.Controls;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// UI Automation (screen readers) names a list item by the item's ToString, not by DisplayMemberPath.
public sealed class ItemNameTests
{
    [Fact]
    public void ListItemsAreReadByTheirLabelNotTheRecordDump()
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                var entry = new ConversationEntry(default!, "アニス", "", default, null, null);
                Assert.Equal("7日", Name(new FormOption("7", "7日"), nameof(FormOption.Label)));
                Assert.Equal("アニス", Name(entry, nameof(ConversationEntry.Name)));
            }
            catch (Exception error) { failure = error; }
        });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join();
        if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }

    private static string Name(object item, string path)
    {
        var list = new ListBox { ItemsSource = new[] { item }, DisplayMemberPath = path };
        return new ListBoxItemAutomationPeer(item, (SelectorAutomationPeer)UIElementAutomationPeer.CreatePeerForElement(list)).GetName();
    }
}
