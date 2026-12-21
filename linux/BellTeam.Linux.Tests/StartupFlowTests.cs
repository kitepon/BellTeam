using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class StartupFlowTests
{
    private static MainWindow Open(FakeServer server, out LinuxWorkspace workspace)
    {
        workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        var window = new MainWindow(workspace, persistPlacement: false) { AutoRetry = false, AccountCheck = () => false };
        window.Show();
        return window;
    }

    [Fact]
    public Task AConnectedServerEntersTheWorkspaceAndListsTheMembers() => Ui.Run(async () =>
    {
        var window = Open(new FakeServer(), out var workspace);
        await window.ConnectAsync("http://localhost:1/");
        Dispatcher.UIThread.RunJobs();
        Assert.Equal(StartupPhase.Ready, window.Startup);
        Assert.Single(window.GetVisualDescendants().OfType<ConversationRow>());
        Assert.Equal("1人オンライン", workspace.OnlineSummary);
        window.Close(); workspace.Dispose();
    });

    [Fact]
    public Task AnUnreachableServerShowsTheFailureScreenAndStaysThereWithoutAutoRetry() => Ui.Run(async () =>
    {
        var window = Open(new FakeServer(down: true), out var workspace);
        await window.ConnectAsync("http://localhost:1/");
        Assert.Equal(StartupPhase.Failure, window.Startup);
        Assert.IsType<StartupFailureView>(window.StartupContent);
        window.Close(); workspace.Dispose();
    });

    [Fact]
    public Task AServerThatNeedsACloudflareLoginShowsTheLoginScreen() => Ui.Run(async () =>
    {
        var window = Open(new FakeServer("""{"authenticated":false,"authMode":"cloudflare"}"""), out var workspace);
        await window.ConnectAsync("http://localhost:1/");
        Assert.Equal(StartupPhase.SignIn, window.Startup);
        Assert.IsType<LoginView>(window.StartupContent);
        window.Close(); workspace.Dispose();
    });

    [Fact]
    public Task ServerSetupOffersOneTapConnectWhenLocalhostResponds() => Ui.Run(async () =>
    {
        string? connected = null;
        var view = new ServerSetupView(url => connected = url, () => { }, probeLocal: _ => Task.FromResult(true));
        await view.ProbeTask;
        Dispatcher.UIThread.RunJobs();
        Assert.True(view.LocalOfferVisible);
        view.ConnectLocal();
        Assert.Equal(ServerSetupView.DefaultLocalServerUrl, connected);
        Assert.Equal(ServerSetupView.DefaultLocalServerUrl, view.Address);
    });

    [Fact]
    public Task ServerSetupClearsTheRefusalWhenTheAddressIsEdited() => Ui.Run(() =>
    {
        var view = new ServerSetupView(_ => throw new ArgumentException("bad address"), () => { }, probeLocal: _ => Task.FromResult(false));
        view.Address = "nope"; view.Continue();
        Assert.Equal("bad address", view.ErrorText);
        view.Address = "http://192.168.1.5:18891";
        Dispatcher.UIThread.RunJobs();
        Assert.Null(view.ErrorText);
        return Task.CompletedTask;
    });

    [Fact]
    public Task ServerSetupHidesLocalOfferWhenLocalhostDoesNotRespond() => Ui.Run(async () =>
    {
        var view = new ServerSetupView(_ => { }, () => { }, probeLocal: _ => Task.FromResult(false));
        await view.ProbeTask;
        Dispatcher.UIThread.RunJobs();
        Assert.False(view.LocalOfferVisible);
    });
}
