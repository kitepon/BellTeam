using System.Net;
using System.Runtime.Versioning;
using System.Text;
using Kitepon.ApprovalBox.Client;
using Kitepon.LoginBilling.Desktop;

namespace BellTeam.Linux;

// The adapter of the child join: ClientApprovalSource draws the component's joinState as the port's ChildJoinState and forwards requestJoin / cancelJoin / leave. The component runs for real; only its login-billing form is a stand-in
// (a real browser sign-in and a real parent phone are not covered here; child-join.md, client-component.md 9).
public sealed class ApprovalSourceJoinTests
{
    private sealed class Form : IChildJoinForm
    {
        public readonly TaskCompletionSource SignedIn = new(), ParentAdds = new();
        public readonly List<string> Calls = [];
        public readonly TaskCompletionSource<string> BoundCode = new();
        public bool HasKey { get; private set; }
        public string? Header(string method, Uri url, byte[] body) => HasKey ? "k" : null;
        public void UseServerTime(long nowMs) { }
        public async Task<IChildJoinRequest> MakeRequestAsync(string provider, CancellationToken ct)
        {
            Calls.Add("make:" + provider);
            await SignedIn.Task.WaitAsync(ct); HasKey = true;
            return new Request(this);
        }
        public Task LeaveAsync(CancellationToken ct) { Calls.Add("leave"); HasKey = false; return Task.CompletedTask; }
        public void Forget() { Calls.Add("forget"); HasKey = false; }
        private sealed class Request(Form form) : IChildJoinRequest
        {
            public string Qr => "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbq4:test";
            public DateTimeOffset ExpiresAt { get; } = DateTimeOffset.UtcNow.AddMinutes(5);
            public Task<string> BoundCodeAsync(CancellationToken ct) => form.BoundCode.Task.WaitAsync(ct);
            public Task AcceptAsync(CancellationToken ct) => form.ParentAdds.Task.WaitAsync(ct);
            public void Dispose() { }
        }
    }

    private static (ClientApprovalSource Source, Form Form, ApprovalBoxClient Client) Make()
    {
        var form = new Form();
        var directory = Path.Combine(Path.GetTempPath(), "abx-join-" + Guid.NewGuid().ToString("N"));
        var client = new ApprovalBoxClient(new ApprovalBoxClientOptions { BaseUri = new Uri("https://approval-box.example"), Join = new ChildJoinOptions { StateDirectory = directory, Form = form } });
        return (new ClientApprovalSource(client, () => []), form, client);
    }
    private static async Task WaitAsync(Func<bool> done) { for (var wait = 0; wait < 200 && !done(); wait++) await Task.Delay(20); }

    [Fact]
    [SupportedOSPlatform("linux")]
    public Task ARegisteredLinuxChildReadsDecisionsWithItsExistingDeviceKey() => Ui.Run(async () =>
    {
        var directory = Directory.CreateTempSubdirectory("bellteam-linux-child-");
        try
        {
            var join = LinuxApprovalBoxDevice.ChildJoin(directory.FullName);
            Directory.CreateDirectory(join.StateDirectory);
            var keyStore = new FileDeviceKeyStore(Path.Combine(join.StateDirectory, "device-key"));
            var keys = new DeviceKeys(keyStore);
            await keys.ForAccountAsync("google", "linux-child-fixture", () => Task.CompletedTask, default);
            File.WriteAllBytes(Path.Combine(join.StateDirectory, "joined"), []);
            var origin = new Uri("https://approval-box.example/");
            using var workspace = new LinuxWorkspace();
            await using var device = new LinuxApprovalBoxDevice(join, null, () => [], origin, new JoinedChildServer());
            using var hub = new ApprovalsHub(workspace, device.Source);

            Assert.Equal(JoinPhase.Joined, device.Source.Join!.Phase);
            device.Attach(hub);
            await WaitAsync(() => device.Source.Decisions.Count != 0);

            Assert.Equal("K-registered-child", Assert.Single(device.Source.Decisions).Id);
            Assert.Equal(JoinPhase.Joined, device.Source.Join!.Phase);
            Assert.NotNull(keys.Pub);
            Assert.Equal(keys.Pub, new DeviceKeys(keyStore).Pub);
        }
        finally { directory.Delete(recursive: true); }
    });

    private sealed class JoinedChildServer : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var uri = request.RequestUri!;
            if (uri.AbsolutePath != "/v1/auth/config")
                Assert.True(request.Headers.Contains("Login-Billing-Key"), "Existing child requests must be signed.");

            var json = uri.AbsolutePath switch
            {
                "/v1/auth/config" => """{"peer_channel":false}""",
                "/v1/me" => """{"user_id":"child-fixture","plan":"active"}""",
                "/v1/decisions" when uri.Query.Contains("pending", StringComparison.Ordinal) =>
                    """{"items":[{"id":"K-registered-child","title":"Fixture decision","status":"pending","version":1}]}""",
                "/v1/decisions" => """{"items":[]}""",
                "/v1/events" => "",
                _ => throw new InvalidOperationException("Unexpected URL " + uri.AbsolutePath)
            };
            var type = uri.AbsolutePath == "/v1/events" ? "text/event-stream" : "application/json";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, type) });
        }
    }

    [Fact]
    public async Task ACancelledBoundCodeLeavesTheSameQrWaiting()
    {
        var (source, form, client) = Make();
        await using var _ = client;
        source.RequestJoin("google");
        form.SignedIn.SetResult();
        await WaitAsync(() => source.Join!.Phase == JoinPhase.Waiting);
        var waiting = source.Join!;
        Assert.Null(waiting.JoinCode);

        using var codeRequest = new CancellationTokenSource();
        var pending = source.BoundCode(codeRequest.Token);
        Assert.False(pending.IsCompleted);
        codeRequest.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
        Assert.Equal(waiting, source.Join);

        form.BoundCode.SetResult("fixture-bound-code");
        Assert.Equal("fixture-bound-code", await source.BoundCode(default));
        Assert.Equal(waiting, source.Join);
        source.CancelJoin();
    }

    [Fact]
    public async Task ASignInThenAParentsAddWalksNotJoinedSigningInWaitingJoinedAndLeaveGoesBack()
    {
        var (source, form, client) = Make();
        await using var _ = client;
        Assert.Equal(JoinPhase.NotJoined, source.Join!.Phase); Assert.False(source.Join.Removed);
        source.RequestJoin("google");
        Assert.Equal(JoinPhase.SigningIn, source.Join!.Phase); Assert.Equal(["make:google"], form.Calls);
        form.SignedIn.SetResult(); await WaitAsync(() => source.Join!.Phase == JoinPhase.Waiting);
        var waiting = source.Join!;
        Assert.Equal(JoinPhase.Waiting, waiting.Phase); Assert.Contains("dev.kitepon.approvalbox", waiting.QrLink); Assert.NotNull(waiting.ExpiresAt);
        form.ParentAdds.SetResult(); await WaitAsync(() => source.Join!.Phase == JoinPhase.Joined);
        Assert.Equal(JoinPhase.Joined, source.Join!.Phase);
        await source.LeaveAsync();
        Assert.Equal(JoinPhase.NotJoined, source.Join!.Phase); Assert.Contains("leave", form.Calls);
    }

    [Fact]
    public async Task CancelEndsTheSignInAndTheRequestAndTheNextRequestStartsClean()
    {
        var (source, form, client) = Make();
        await using var _ = client;
        source.RequestJoin("apple"); source.CancelJoin();
        Assert.Equal(JoinPhase.NotJoined, source.Join!.Phase);
        form.SignedIn.SetResult(); await Task.Delay(100);
        Assert.Equal(JoinPhase.NotJoined, source.Join!.Phase);   // the ended sign-in leaves nothing behind
        source.RequestJoin("google");
        Assert.Equal(JoinPhase.Waiting, await Task.Run(async () => { await WaitAsync(() => source.Join!.Phase == JoinPhase.Waiting); return source.Join!.Phase; }));
        source.CancelJoin(); Assert.Equal(JoinPhase.NotJoined, source.Join!.Phase);
    }
}
