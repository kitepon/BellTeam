using Avalonia;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Platform;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class LatticeWindowTests
{
    // One 工程表 window per app; it reads only while shown; closing drops it so the next open is a fresh one.
    [Fact]
    public Task TheWindowIsSingleAndReadsOnlyWhileShown() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("list")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = LatticeWindow.Open(workspace, _ => Task.CompletedTask);
        Assert.Same(window, LatticeWindow.Open(workspace, _ => Task.CompletedTask));
        Assert.Equal((1360, 860, 900, 600), (window.Width, window.Height, window.MinWidth, window.MinHeight));
        window.Sync();
        await Task.Delay(100);
        Assert.False(window.ListSettled);
        window.Show();
        for (var wait = 0; wait < 100 && !window.ListSettled; wait++) await Task.Delay(20);
        Assert.True(window.ListSettled);
        window.Close();
        Assert.NotSame(window, LatticeWindow.Open(workspace, _ => Task.CompletedTask));
        LatticeWindow.Current!.Close();
    });

    // F90: a poll that brings the same list keeps the page (cards and scroll position).
    [Fact]
    public Task AnUnchangedChartListIsNotRedrawn() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("list-many")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask) { Height = 600 };
        window.Show();
        for (var wait = 0; wait < 100 && !window.ListSettled; wait++) await Task.Delay(20);
        window.UpdateLayout();
        window.ScrollListToEnd(); window.UpdateLayout();
        Avalonia.Controls.ScrollViewer List() => Avalonia.VisualTree.VisualExtensions.GetVisualDescendants(window).OfType<Avalonia.Controls.ScrollViewer>().First();
        var (view, offset) = (List(), List().Offset.Y);
        Assert.True(offset > 0);
        window.RenderList(); window.UpdateLayout();
        Assert.Same(view, List());
        Assert.Equal(offset, List().Offset.Y);
        window.Close();
    });

    // Oldest goal (screen-spec "Card states"): a marked card gets the orange frame and the text capsule, an unmarked one nothing, and the spoken name carries the text.
    [Fact]
    public Task OldestGoalMarksTheCardWithFrameAndText() => Ui.Run(() =>
    {
        var grid = new Avalonia.Controls.Grid(); LatticeLook.MarkOldest(grid, null, 14);
        Assert.Empty(grid.Children);
        LatticeLook.MarkOldest(grid, "tree", 14);
        Assert.Equal(2, grid.Children.Count);
        Assert.Equal(LinuxStrings.Lattice_OldestTree, ((Avalonia.Controls.TextBlock)((Avalonia.Controls.Border)grid.Children[1]).Child!).Text);
        Assert.Equal($"{LinuxStrings.Lattice_OldestGoal.TrimStart('◆', ' ')}, x", LatticeLook.OldestName("goal", "x"));
        Assert.Equal("x", LatticeLook.OldestName(null, "x"));
        return Task.CompletedTask;
    });

    // The oldest-goal capsule sits above the card's text (title in ツリー, state row in 担当), and nothing clips it away.
    [Theory]
    [InlineData("tree")]
    [InlineData("board")]
    public Task TheOldestGoalCapsuleStaysOffTheCardText(string page) => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("chart")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var view = LatticeChartPage.View; LatticeChartPage.View = page;
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask);
        try
        {
            window.Show(); window.OpenChart("lattice");
            for (var wait = 0; wait < 100 && window.Chart!.Feed.Snapshot is null; wait++) await Task.Delay(20);
            var snapshot = window.Chart!.Feed.Snapshot!;
            string[] ids = [.. snapshot.Cards.Select(card => card.Id)];
            Avalonia.Controls.Control tree = page == "tree" ? window.Chart.Tree : window.Chart.Board;
            var marked = snapshot with { Focus = new LatticeFocus { GoalCardIds = ids[..1], CardIds = ids } };
            if (page == "tree") window.Chart.Tree.Show(marked, "工程表"); else window.Chart.Board.Show(marked, null, DateTimeOffset.UtcNow);
            window.UpdateLayout();
            var cards = Avalonia.VisualTree.VisualExtensions.GetVisualDescendants(tree).OfType<Avalonia.Controls.Button>().ToList();
            Assert.NotEmpty(cards);
            foreach (var card in cards)
            {
                var all = Avalonia.VisualTree.VisualExtensions.GetVisualDescendants(card).ToList();
                var capsule = (Avalonia.Controls.Border)all.OfType<Avalonia.Controls.TextBlock>().Single(text => text.Text == LinuxStrings.Lattice_OldestGoal || text.Text == LinuxStrings.Lattice_OldestTree).Parent!;
                double Top(Avalonia.Visual visual) => Avalonia.VisualExtensions.TranslatePoint(visual, default, card)!.Value.Y;
                foreach (var other in all.OfType<Avalonia.Controls.TextBlock>().Where(text => text != capsule.Child))
                    Assert.True(Top(capsule) + capsule.Bounds.Height <= Top(other) + 1, $"capsule {Top(capsule)}+{capsule.Bounds.Height} {other.Text} {Top(other)}");
                for (var parent = Avalonia.VisualTree.VisualExtensions.GetVisualParent(capsule); parent is not null && parent != tree; parent = Avalonia.VisualTree.VisualExtensions.GetVisualParent(parent))
                    Assert.False(parent.ClipToBounds, parent.GetType().Name);
            }
        }
        finally { LatticeChartPage.View = view; window.Close(); }
    });

    // 0/0 charts are not listed, and they do not count for the one-chart shortcut (screen-spec 一覧, task a107).
    [Theory]
    [InlineData("list", 5, false)]
    [InlineData("single", 0, true)]
    public Task ZeroChartsAreNotListed(string scene, int cards, bool opened) => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture(scene)));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask);
        window.Show();
        for (var wait = 0; wait < 100 && !window.ListSettled; wait++) await Task.Delay(20);
        window.UpdateLayout();
        Assert.Equal(cards, Avalonia.VisualTree.VisualExtensions.GetVisualDescendants(window).OfType<Avalonia.Controls.Button>().Count(button => Avalonia.Automation.AutomationProperties.GetAutomationId(button) == "lattice-chart-card"));
        Assert.Equal(opened, window.Chart is not null);
        window.Close();
    });

    // The list row's `reminders` shows the 催促 badge on that chart's card only; a row without the field shows none (chart-nudge-badge-linux).
    [Fact]
    public Task TheReminderBadgeIsOnlyOnChartsWithReminders() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("list")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask);
        window.Show();
        for (var wait = 0; wait < 100 && !window.ListSettled; wait++) await Task.Delay(20);
        window.UpdateLayout();
        var badges = Avalonia.VisualTree.VisualExtensions.GetVisualDescendants(window).OfType<Avalonia.Controls.TextBlock>().Count(text => text.Text == "催促");
        Assert.Equal(2, badges);
        var list = new LatticeChartList { Charts = [new() { ProjectId = "a", Counts = new(1, 0, 0, 0, 0), Reminders = true }, new() { ProjectId = "b", Counts = new(1, 0, 0, 0, 0) }] };
        Assert.Equal([true, false], LatticeChart.ListItems(list, _ => null).Select(item => item.Reminders));
        window.Close();
    });

    // Fractions count only the counted cards off the wire (a96): t03 is a finished tree and leaves the ring, the tree root and its phase; t02 is hidden but counts.
    [Fact]
    public Task FractionsCountOnlyCountedCards() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("chart")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask);
        window.Show(); window.OpenChart("lattice");
        for (var wait = 0; wait < 100 && window.Chart!.Feed.Snapshot is null; wait++) await Task.Delay(20);
        var snapshot = window.Chart!.Feed.Snapshot!;
        Assert.Equal((10, 2), (LatticeChart.Counts(snapshot).Total, LatticeChart.Counts(snapshot).Done));
        var node = LatticeChart.Tree(snapshot, "工程表").Nodes.ToDictionary(item => item.Key);
        Assert.Equal((2, 10), (node["root"].Done, node["root"].Total));
        Assert.Equal((2, 2), (node["phase:p1/ph1"].Done, node["phase:p1/ph1"].Total));
        window.Close();
    });

    // At phone width every header control stays inside the page and left of the gear, and the tree opens on a card.
    [Fact]
    public Task APhoneWidthChartKeepsTheHeaderUncutAndOpensTheTreeOnACard() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("chart")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var view = LatticeChartPage.View; LatticeChartPage.View = "tree";
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask) { MinWidth = 0, Width = 400, Height = 800 };
        try
        {
            window.Show(); window.OpenChart("lattice");
            for (var wait = 0; wait < 100 && window.Chart!.Feed.Snapshot is null; wait++) await Task.Delay(20);
            window.UpdateLayout(); await Task.Delay(100); window.UpdateLayout();
            var controls = Avalonia.VisualTree.VisualExtensions.GetVisualDescendants(window).OfType<Avalonia.Controls.Button>().ToList();
            Avalonia.Rect At(Avalonia.Controls.Control control) => new(Avalonia.VisualExtensions.TranslatePoint(control, default, window)!.Value, control.Bounds.Size);
            Avalonia.Controls.Button Id(string id) => controls.Single(button => Avalonia.Automation.AutomationProperties.GetAutomationId(button) == id);
            var gear = At(Id("lattice-chart-settings"));
            foreach (var id in new[] { "lattice-switcher", "lattice-view-tree", "lattice-view-lanes", "lattice-view-history" })
            {
                Assert.True(At(Id(id)).Right <= gear.Left, id);
                Assert.False(At(Id(id)).Intersects(gear), id);
            }
            var scroller = Avalonia.VisualTree.VisualExtensions.FindAncestorOfType<Avalonia.Controls.ScrollViewer>(window.Chart!.Tree)!;
            Assert.True(scroller.Offset.X > 0);
        }
        finally { LatticeChartPage.View = view; window.Close(); }
    });

    // The card entrance, the change settle, the completion bloom and the card-to-detail morph start their animations on real controls (a wrong target type throws when the animation is applied).
    [Fact]
    public Task TheCardAnimationsStartOnTheirControls() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("chart")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask);
        window.Show(); window.OpenChart("lattice");
        var chart = window.Chart!;
        for (var wait = 0; wait < 100 && chart.Feed.Snapshot is null; wait++) await Task.Delay(20);
        var snapshot = chart.Feed.Snapshot!;
        string[] ids = [.. snapshot.Cards.Select(card => card.Id)];
        chart.Board.Show(snapshot, new LatticeDiff(false, ids.Take(3).ToArray(), ids.Skip(3).Take(3).ToArray(), ids.Skip(6).Take(3).ToArray()), DateTimeOffset.UtcNow);
        window.UpdateLayout();
        chart.OpenDetail(ids[3]);
        await Task.Delay(50);
        Assert.Equal(ids[3], chart.SelectedCard);
        window.Close();
    });

    // Tasks of other charts that wait on a card (screen-spec 詳細: 次の工程 and the waiters): after the successors, oldest first, a retired one never, missing = none.
    [Fact]
    public void TheDetailListsWaitersOfOtherChartsOldestFirst()
    {
        var snapshot = System.Text.Json.JsonSerializer.Deserialize<LatticeSnapshot>("""
            {"projectId":"proj","members":[{"botId":"bot-k","name":"キロ"}],
             "cards":[{"id":"p1/t01","title":"出す","state":"in-progress","producer":"bot-k","waiters":[
                        {"ref":"b:p/new","reason":"新しい方","since":"2026-11-28T03:00:00Z"},
                        {"ref":"a:p/old","reason":"","since":"2026-11-28T01:00:00Z"},
                        {"ref":"c:p/gone","since":"2026-11-28T02:00:00Z"},
                        {"ref":"d:p/unread","since":"2026-11-28T02:30:00Z"}]},
                      {"id":"p1/t02","title":"次","state":"pending"}],
             "edges":[{"from":"p1/t01","to":"p1/t02","waiting":true}],
             "externals":[{"id":"b:p/new","projectId":"b","cardId":"p/new","chartName":"B","title":"待つ工程","state":"pending","finished":false,"producer":"bot-k"},
                          {"id":"a:p/old","projectId":"a","cardId":"p/old","chartName":"A","title":"先に待った工程","state":"done","finished":true},
                          {"id":"c:p/gone","projectId":"c","cardId":"p/gone","title":"外れた工程","state":"retired","finished":true}]}
            """, BellApi.Json)!;
        var detail = LatticeChart.Detail(snapshot, "p1/t01", DateTimeOffset.Parse("2026-11-28T04:00:00Z"))!;
        Assert.Equal(["先に待った工程", "ほかの工程表の工程", "待つ工程"], detail.Waiting!.Select(waiter => waiter.Title));
        Assert.Equal(new LatticeCardRef("a", "p/old"), detail.Waiting![0].External);
        Assert.Equal(("Aの工程表", LatticeChart.ExternalUnread, "新しい方"), (detail.Waiting[0].Chart, detail.Waiting[1].StateText, detail.Waiting[2].Reason));
        Assert.Equal("次の工程：「待つ工程」（Bの工程表）、" + detail.Waiting[2].StateText, detail.Waiting[2].Label);
        Assert.Equal(["次"], detail.Next.Select(link => link.Title));
        Assert.Empty(LatticeChart.Detail(snapshot, "p1/t02", DateTimeOffset.UtcNow)!.Waiting!);
        Assert.Equal(0, LatticeChart.Counts(snapshot).Connections);   // a waiter is no 接続 of this card
    }

    // The 接続 panel starts folded to the right-edge handle (count red: a row's producer is in ブロック); the handle opens it, its close folds it, and the choice outlives the chart.
    [Fact]
    public Task TheConnectionPanelStartsFoldedAndRemembersItsState() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("chart")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        LatticeChartPage.WaitsOpen = false;
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask);
        window.Show(); window.OpenChart("lattice");
        for (var wait = 0; wait < 100 && window.Chart!.Feed.Snapshot is null; wait++) await Task.Delay(20);
        Avalonia.Controls.Button? Find(string id) { window.UpdateLayout(); return Avalonia.VisualTree.VisualExtensions.GetVisualDescendants(window).OfType<Avalonia.Controls.Button>().FirstOrDefault(button => Avalonia.Automation.AutomationProperties.GetAutomationId(button) == id); }
        var rows = LatticeChart.ConnectionRows(window.Chart!.Feed.Snapshot!, window.Now()).Count; Assert.True(rows > 0);
        var handle = Find("lattice-waits-open");
        Assert.NotNull(handle); Assert.Null(Find("lattice-waits-close"));
        Assert.Equal($"接続を開く、{rows}件", Avalonia.Automation.AutomationProperties.GetName(handle!));
        handle!.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
        Assert.True(LatticeChartPage.WaitsOpen); Assert.NotNull(Find("lattice-waits-close")); Assert.Null(Find("lattice-waits-open"));
        window.ShowList(); window.OpenChart("lattice");
        for (var wait = 0; wait < 100 && window.Chart!.Feed.Snapshot is null; wait++) await Task.Delay(20);
        Find("lattice-waits-close")!.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
        Assert.False(LatticeChartPage.WaitsOpen); Assert.NotNull(Find("lattice-waits-open"));
        window.Close();
    });

    // The 相関図 window has the same single-instance and minimum-size contract (480x360 of graph).
    [Fact]
    public Task TheWorkGraphWindowIsSingleWithAMinimumSize() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace();
        var window = WorkGraphWindow.Open(workspace, _ => Task.CompletedTask);
        Assert.Same(window, WorkGraphWindow.Open(workspace, _ => Task.CompletedTask));
        Assert.Equal((480, 360), (window.MinWidth, window.MinHeight));
        // A screen reader reads the canvas as the group 「相関図」 whose children are the members and requests (none yet).
        var peer = Avalonia.Automation.Peers.ControlAutomationPeer.CreatePeerForElement(window.Graph);
        Assert.Equal("相関図", peer.GetName());
        Assert.Empty(peer.GetChildren());
        window.Show(); window.Close();
        Assert.Null(WorkGraphWindow.Current);
        await Task.CompletedTask;
    });

    // The avatar's representative colour (Mac AvatarTone): a vivid picture gives its hue, a grey one gives none.
    [Fact]
    public Task AnAvatarsRepresentativeColourFollowsItsVividPixels() => Ui.Run(async () =>
    {
        static Bitmap Solid(byte red, byte green, byte blue)
        {
            var pixels = new byte[4 * 4 * 4];
            for (var i = 0; i < pixels.Length; i += 4) { pixels[i] = blue; pixels[i + 1] = green; pixels[i + 2] = red; pixels[i + 3] = 255; }
            var pin = System.Runtime.InteropServices.GCHandle.Alloc(pixels, System.Runtime.InteropServices.GCHandleType.Pinned);
            try { return new Bitmap(PixelFormat.Bgra8888, AlphaFormat.Unpremul, pin.AddrOfPinnedObject(), new PixelSize(4, 4), new Vector(96, 96), 16); } finally { pin.Free(); }
        }
        var red = WorkGraphColors.Representative(Solid(220, 30, 30));
        Assert.NotNull(red);
        Assert.True(red!.Value.R > red.Value.G * 2 && red.Value.R > red.Value.B * 2);
        Assert.Null(WorkGraphColors.Representative(Solid(128, 128, 128)));

        // Member accent: the picture's colour; the profile colour without a picture or for a grey one; text stays readable on white.
        var rose = BellColors.Accent("rose");
        Task Read((string, string?)[] members, Bitmap picture) => BellColors.ReadTonesAsync("tone", members, _ => Task.FromResult(picture), () => { });
        await Read([("tone-red", "1"), ("tone-grey", "1")], Solid(220, 30, 30));
        Assert.Equal(red.Value, BellColors.Accent("tone-red", "rose"));
        await Read([("tone-red", "2"), ("tone-grey", "1")], Solid(128, 128, 128));
        Assert.Equal(rose, BellColors.Accent("tone-red", "rose"));
        await Read([("tone-grey", null)], Solid(128, 128, 128));
        Assert.Equal(rose, BellColors.Accent("tone-grey", "rose"));
        foreach (var name in new[] { "violet", "rose", "indigo", "sky", "mint", "amber" })
        {
            var accent = BellColors.Accent(name); var ink = BellColors.Readable(accent);
            byte Over(byte top, byte bottom) => (byte)Math.Round((top * 46 + bottom * 209) / 255.0);
            var tint = Color.FromRgb(Over(accent.R, 0xF1), Over(accent.G, 0xEC), Over(accent.B, 0xFF));
            static double L(byte v) { var c = v / 255.0; return c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4); }
            double Luminance(Color c) => 0.2126 * L(c.R) + 0.7152 * L(c.G) + 0.0722 * L(c.B);
            Assert.True((Luminance(tint) + 0.05) / (Luminance(ink) + 0.05) >= 4.5, name);
        }
        await Task.CompletedTask;
    });

    // windows-architecture.md "メンバーの色": the state table of a member's colour.
    [Fact]
    public Task AMembersColourStaysOnAFailedLoadAndGoesWithTheMemberOrServer() => Ui.Run(async () =>
    {
        static Bitmap Solid(byte red, byte green, byte blue)
        {
            var pixels = new byte[4 * 4 * 4];
            for (var i = 0; i < pixels.Length; i += 4) { pixels[i] = blue; pixels[i + 1] = green; pixels[i + 2] = red; pixels[i + 3] = 255; }
            var pin = System.Runtime.InteropServices.GCHandle.Alloc(pixels, System.Runtime.InteropServices.GCHandleType.Pinned);
            try { return new Bitmap(PixelFormat.Bgra8888, AlphaFormat.Unpremul, pin.AddrOfPinnedObject(), new PixelSize(4, 4), new Vector(96, 96), 16); } finally { pin.Free(); }
        }
        var theme = BellColors.Accent("rose");
        var changes = 0;
        Task Read(string server, (string, string?)[] members, Func<string, Task<Bitmap>> load) => BellColors.ReadTonesAsync(server, members, load, () => changes++);
        Func<string, Task<Bitmap>> red = _ => Task.FromResult(Solid(220, 30, 30)), broken = _ => throw new IOException();
        Color A() => BellColors.Accent("keep-a", "rose");

        await Read("one", [("keep-a", "1")], red);
        var shown = A();
        Assert.NotEqual(theme, shown);
        await Read("one", [("keep-a", "2")], broken);
        Assert.Equal(shown, A());
        // A failed load is asked again; a late failure of an older picture does not disturb the newer one.
        var late = new TaskCompletionSource<Bitmap>();
        var older = Read("one", [("keep-a", "3")], _ => late.Task);
        await Read("one", [("keep-a", "4")], red);
        late.SetException(new IOException()); await older;
        var reads = 0;
        await Read("one", [("keep-a", "4")], _ => { reads++; return Task.FromResult(Solid(220, 30, 30)); });
        Assert.Equal(0, reads);
        Assert.Equal(shown, A());

        var before = changes;
        await Read("one", [], broken);
        Assert.Equal(theme, A());
        Assert.Equal(before + 1, changes);
        await Read("one", [("keep-a", "1")], red);
        await Read("two", [("keep-a", "1")], broken);
        Assert.Equal(theme, A());
    });
}
