using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using BellTeam.Linux;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Android;

// The phone settings page (docs/android-architecture.md): connection, 利用と課金 with the purchase rows, and the app's version. The Linux SettingsWindow is a Window and cannot be built on Android,
// so the page is written here from the same SettingsUi parts, in the order of the Mac settings list; the other Mac items arrive as pages of their own.
public sealed class PhoneSettingsPage : ScrollViewer
{
    protected override Type StyleKeyOverride => typeof(ScrollViewer);   // without it a subclass gets no scrolling template
    public PhoneSettingsPage(LinuxWorkspace workspace, AccessSession access, ISessionTokenStore tokens, Action changeServer, Action signOut, Action openDetails, CancellationToken token)
    {
        var column = new StackPanel { Margin = new Thickness(16, 8, 16, 24), Spacing = 14 };

        // The other Mac settings pages (AI, terminals, features, display, update, stop) are the Linux screens, opened as a page of their own.
        var details = new Button { Classes = { "plain" }, Background = BellTheme.ProminentFill, Foreground = Brushes.White, Padding = new Thickness(16, 12), HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Center, Content = AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_1 };
        details.Click += (_, _) => openDetails();
        column.Children.Add(details);

        var connection = new StackPanel();
        connection.Children.Add(CardTitle(SettingsIcons.Globe, AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_2, 17));
        connection.Children.Add(Text(AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_3, 13, Muted, null, new Thickness(0, 12, 0, 2)));
        connection.Children.Add(Text(workspace.Server, 15, Ink));
        var change = Capsule(AndroidStrings.AccessLogin_AccessLoginPage_1, Fill, Ink, 8, 13, new Thickness(14, 8)); change.FontWeight = FontWeight.Normal; change.HorizontalAlignment = HorizontalAlignment.Left; change.Margin = new Thickness(0, 12, 0, 0); change.Click += (_, _) => changeServer();
        connection.Children.Add(change);
        // Cloudflare Access servers: the login lives in the WebView and the container, so leaving it is an explicit step (Windows has the same button).
        if (workspace.AuthMode == "cloudflare")
        {
            var leave = Capsule(AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_5, Fill, Ink, 8, 13, new Thickness(14, 8)); leave.FontWeight = FontWeight.Normal; leave.HorizontalAlignment = HorizontalAlignment.Left; leave.Margin = new Thickness(0, 8, 0, 0); var leaveLabel = leave.Content; var leaving = false;   // F20: the first press asks, the second signs out; leaving the button takes the question back
            leave.Click += (_, _) => { if (leaving) { leaving = false; leave.Content = leaveLabel; signOut(); } else { leaving = true; leave.Content = AndroidStrings.PhoneSettingsPage_Confirm_SignOut; } };
            leave.LostFocus += (_, _) => { if (leaving) { leaving = false; leave.Content = leaveLabel; } };
            connection.Children.Add(leave);
        }
        column.Children.Add(Card(connection));

        var role = AccountStore.CreateRoleCard(workspace.Management.Api.Origin, access, tokens, token);
        column.Children.Add(Card(new StackPanel
        {
            Spacing = 12,
            Children = { new AccountCard(token, roleCard: role), role },
        }));

        // Contract 1.75 11.12: the devices of the user's server and ending one (only a server that keeps home sessions has the list).
        if (workspace.SessionLoginRequired && workspace.Connected) column.Children.Add(Card(new HomeSessionsCard(workspace, signOut, token)));

        var billing = new StackPanel();
        billing.Children.Add(CardTitle(SettingsIcons.Card, AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_6, 17));
        billing.Children.Add(Text(AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_7, 14, Muted, null, new Thickness(0, 14, 0, 6)));
        // F14: no PurchaseEntry here: its sentence sends the person to buy on an Apple device, and this phone buys through the Google Play card above.
        var notice = new StackPanel();
        billing.Children.Add(Link(AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_8, SettingsWindow.PrivacyPolicyUrl, notice)); billing.Children.Add(Link(AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_9, SettingsWindow.SupportUrl, notice)); billing.Children.Add(notice);
        column.Children.Add(Card(billing));

        column.Children.Add(SettingsLanguage.Section(new SettingsStore(SettingsStore.UserDirectory)));

        var about = new StackPanel();
        about.Children.Add(CardTitle(SettingsIcons.Info, AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_10, 17));
        about.Children.Add(Text(AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_11, 13, Muted, null, new Thickness(0, 12, 0, 2)));
        about.Children.Add(Text(Version(), 15, Ink));
        about.Children.Add(Text(AndroidStrings.PhoneSettingsPage_About_Operator, 13, Muted, null, new Thickness(0, 12, 0, 2))); about.Children.Add(Text(SettingsWindow.OperatorName, 15, Ink));
        about.Children.Add(Text(AndroidStrings.PhoneSettingsPage_About_Contact, 13, Muted, null, new Thickness(0, 12, 0, 2))); about.Children.Add(Text(SettingsWindow.ContactAddress, 15, Ink));
        var aboutNotice = new StackPanel();
        about.Children.Add(Link(AndroidStrings.PhoneSettingsPage_About_Terms, SettingsWindow.TermsUrl, aboutNotice)); about.Children.Add(Link(AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_8, SettingsWindow.PrivacyPolicyUrl, aboutNotice)); about.Children.Add(aboutNotice);
        column.Children.Add(Card(about));

        Content = column;
    }

    private static StackPanel CardTitle(string glyph, string title, double size)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        line.Children.Add(Glyph(glyph, size + 3, Ink)); var text = Text(title, size, Ink, FontWeight.SemiBold); text.VerticalAlignment = VerticalAlignment.Center; line.Children.Add(text);
        return line;
    }

    private static string Version() => MainActivity.Current.PackageManager?.GetPackageInfo(MainActivity.Current.PackageName!, 0)?.VersionName ?? AndroidStrings.PhoneSettingsPage_Version_1;

    // The system browser (ExternalLink.Opener); a failure is shown on the page, never swallowed.
    private Button Link(string label, string url, Panel notice)
    {
        var button = Capsule(label, Fill, Ink, 8, 13, new Thickness(14, 8)); button.FontWeight = FontWeight.Normal; button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 8, 0, 0);
        button.Click += (_, _) =>
        {
            notice.Children.Clear();
            try { ExternalLink.Launch(new Uri(url)); }
            catch (Exception error) { notice.Children.Add(Banner(AndroidStrings.PhoneSettingsPage_Link_1(UserError.Text(error)))); }
        };
        return button;
    }
}
