using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class MachineToolDetailTests
{
    [Fact]
    public Task FoldedEditKeepsTheSummaryAndShowsTheSuppliedFileDetails() => Ui.Run(() =>
    {
        using var workspace = new LinuxWorkspace();
        var row = new MachineEntry(workspace);
        row.Update(Row("tool_use", "fold", """
            {"kind":"edit","files":[
                {"path":"a.cs","old_text":"before","new_text":"after"},
                {"path":"b.cs","diff":"@@ -1 +1 @@\n-old\n+new","truncated":true}
            ]}
            """));
        Assert.Empty(row.GetVisualDescendants().OfType<Expander>());
        var fold = row.GetVisualDescendants().OfType<Button>().Single();
        fold.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));

        var changes = row.GetVisualDescendants().OfType<Expander>().Single();
        Assert.Equal(LinuxStrings.MachineTool_Changes, changes.Header);
        Assert.False(changes.IsExpanded);
        var files = Assert.IsType<StackPanel>(changes.Content).Children.OfType<Expander>().ToArray();
        Assert.Equal(new[] { "a.cs", "b.cs" }, files.Select(file => Assert.IsType<TextBlock>(file.Header).Text));
        Assert.Equal(new[] { "before", "after" }, Assert.IsType<StackPanel>(files[0].Content).Children.OfType<TextBox>().Select(box => box.Text));
        var patch = Assert.IsType<StackPanel>(files[1].Content).Children;
        Assert.Equal("@@ -1 +1 @@\n-old\n+new", Assert.Single(patch.OfType<TextBox>()).Text);
        Assert.Equal(LinuxStrings.MachineTool_Truncated, Assert.Single(patch.OfType<TextBlock>()).Text);
        return Task.CompletedTask;
    });

    [Theory]
    [InlineData("tool_result", "{\"kind\":\"command\",\"exit_code\":0}", 0)]
    [InlineData("tool_result", "{\"kind\":\"command\",\"exit_code\":7}", 7)]
    [InlineData("tool_use", "null", null)]
    public Task ShownRowOnlyDisplaysAnObservedExitCode(string view, string detail, int? exitCode) => Ui.Run(() =>
    {
        using var workspace = new LinuxWorkspace();
        var message = Row(view, "show", detail);
        Assert.True(MachineEntry.IsEntry(message.MachineEvent!));
        var row = new MachineEntry(workspace);
        row.Update(message);
        var lines = row.GetVisualDescendants().OfType<TextBlock>().Select(line => line.Text).ToArray();
        Assert.Equal(exitCode is int code ? new[] { "Edit activity", LinuxStrings.MachineTool_ExitCode(code) } : new[] { "Edit: summary" }, lines);
        return Task.CompletedTask;
    });

    private static TimelineMessage Row(string view, string display, string detail) =>
        JsonSerializer.Deserialize<TimelineMessage>($$"""
            {"id":"row","at":"2026-12-01T00:00:00Z","kind":"machine_event","message":"Edit activity",
             "machine_event":{"seq":1,"view":"{{view}}","display":"{{display}}","fold_group":"tools","fold_count":1,
             "tool":{"name":"Edit","summary":"summary","detail":{{detail}} } } }
            """, BellApi.Json)!;
}
