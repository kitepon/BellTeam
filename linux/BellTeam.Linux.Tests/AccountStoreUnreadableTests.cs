using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// Fail closed: a kept record the library cannot read pays nothing, the gate opens without throwing, and signing out there removes the record.
public sealed class AccountStoreUnreadableTests
{
    [Fact]
    public Task AnUnreadableRecordLandsOnTheGateAndSignOutClearsIt() => Ui.Run(() =>
    {
        var home = Directory.CreateTempSubdirectory("bellteam-unreadable-"); var old = Environment.GetEnvironmentVariable("XDG_DATA_HOME");
        try
        {
            Environment.SetEnvironmentVariable("XDG_DATA_HOME", home.FullName); LinuxAccountStore.Local = null;
            var record = Path.Combine(home.FullName, "BellTeam", "login-billing", "local");
            Directory.CreateDirectory(Path.GetDirectoryName(record)!); File.WriteAllText(record, "not json");

            Assert.True(MainWindow.NeedsAccount());
            using var gate = new LinuxAccountGate(() => { }, () => { }, preServer: true);
            var texts = gate.Card.GetLogicalDescendants().OfType<TextBlock>().Select(text => text.Text).ToList();
            Assert.Contains(LocalFormText.Failure("pass_store_unavailable"), texts);
            gate.Card.GetLogicalDescendants().OfType<Button>().Single(button => (string?)button.Content == StoreAccountText.SignOut).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Assert.False(File.Exists(record));
        }
        finally { Environment.SetEnvironmentVariable("XDG_DATA_HOME", old); LinuxAccountStore.Local = null; home.Delete(recursive: true); }
        return Task.CompletedTask;
    });
}
