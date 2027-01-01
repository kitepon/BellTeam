using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux.Tests;

// docs/architecture/app-harness-list.md: the pickers follow the server's list, and OpenCode starts from first setup.
public sealed class HarnessListScreenTests
{
    private static string[] Names(ModelPicker picker) => picker.GetLogicalDescendants().OfType<ComboBox>().First().Items.Cast<object>().Select(item => item is FormOption option ? option.Label : item.ToString()!).ToArray();

    [Fact]
    public Task TheMemberPickerOffersTheServersRowsAndKeepsAnUnknownSavedValue() => Ui.Run(() =>
    {
        var list = HarnessList.Parse(JsonDocument.Parse("""{"harnesses":[{"id":"newai","name":"New AI","uses":["member"]},{"id":"claude","name":"Claude","uses":["member"]},{"id":"bg","name":"Background only","uses":["background"]}]}""").RootElement);
        var picker = new ModelPicker(new BotSettings { Name = "a", Harness = "gone" }, list);
        var names = Names(picker);
        Assert.Equal(["New AI", "Claude", LinuxStrings.MemberEditors_ModelPicker_1("gone")], names);
        return Task.CompletedTask;
    });

    private sealed class Server : HttpMessageHandler
    {
        public readonly List<string> Writes = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            if (request.Method != HttpMethod.Get) Writes.Add(request.RequestUri!.PathAndQuery + " " + await request.Content!.ReadAsStringAsync(token));
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Blocked, Encoding.UTF8, "application/json") };
        }
    }
    private const string Blocked = """{"phase":"authenticate","harness":"opencode","complete":false,"harnesses":[{"id":"opencode","name":"OpenCode"}],"startTerms":"The trial terms","auth":{"status":"blocked","message":"Update the app"}}""";

    [Fact]
    public Task FirstSetupOffersAnApiKeyAndTheTrialTerms() => Ui.Run(async () =>
    {
        var server = new Server(); var keys = new List<string>();
        using var view = new OnboardingView(new SetupApi(new BellApi(new("http://localhost/"), server)), JsonSerializer.Deserialize<SetupState>(Blocked, BellApi.Json)!,
            _ => Task.CompletedTask, () => { }, saveKey: key => { keys.Add(key); return Task.CompletedTask; });
        string[] Texts() => view.GetLogicalDescendants().OfType<TextBlock>().Select(block => block.Text ?? "").ToArray();
        Button Named(string name) => view.GetLogicalDescendants().OfType<Button>().Single(button => button.Name == name);
        async Task Press(string name) { Named(name).RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); for (var wait = 0; wait < 100 && view.Busy; wait++) await Task.Delay(20); Dispatcher.UIThread.RunJobs(); }
        Assert.Contains("The trial terms", Texts());
        Assert.DoesNotContain("Update the app", Texts()); // that sentence speaks to apps without this screen
        view.GetLogicalDescendants().OfType<TextBox>().Single().Text = "k-1";
        await Press("setup-save-key");
        Assert.Equal(["k-1"], keys);
        await Press("setup-agree-start");
        Assert.Equal("/api/setup/auth/start {\"terms_shown\":true}", Assert.Single(server.Writes));
    });
}
