using Tmds.DBus.Protocol;

namespace BellTeam.Linux;

/// <summary>The OS reduce-motion setting. Linux reads the desktop portal and follows its changes; the Android app replaces <see cref="Reduced"/>.</summary>
public static class SystemMotion
{
    private const string Service = "org.freedesktop.portal.Desktop", Path = "/org/freedesktop/portal/desktop", Interface = "org.freedesktop.portal.Settings";
    private const string Appearance = "org.freedesktop.appearance", AppearanceKey = "reduced-motion", Gnome = "org.gnome.desktop.interface", GnomeKey = "enable-animations";
    private static volatile bool reducedMotion, animationsOff;
    private static readonly Lazy<Task> watch = new(() => Task.Run(WatchAsync));

    public static Func<bool> Reduced { get; set; } = () => { _ = watch.Value; return reducedMotion || animationsOff; };

    /// <summary>Raised when the setting may have changed, so a graph whose clock stopped draws again.</summary>
    public static event Action? Changed;
    public static void NotifyChanged() => Changed?.Invoke();

    internal static void Apply(string space, string key, VariantValue value)
    {
        if (space == Appearance && key == AppearanceKey) reducedMotion = value.GetUInt32() == 1;
        else if (space == Gnome && key == GnomeKey) animationsOff = !value.GetBool();
        else return;
        NotifyChanged();
    }

    // The connection lives as long as the app, so a change in the OS settings reaches an open graph.
    private static async Task WatchAsync()
    {
        try
        {
            var bus = new DBusConnection(DBusAddress.Session ?? throw new InvalidOperationException("no session bus"));
            await bus.ConnectAsync().ConfigureAwait(false);
            await bus.WatchSignalAsync<(string Space, string Key, VariantValue Value)>(Service, Path, Interface, "SettingChanged",
                (message, _) => { var reader = message.GetBodyReader(); return (reader.ReadString(), reader.ReadString(), reader.ReadVariantValue()); },
                changed => { if (changed.HasValue) Apply(changed.Value.Space, changed.Value.Key, changed.Value.Value); }, ObserverFlags.None, false, null).ConfigureAwait(false);
            foreach (var (space, key) in new[] { (Appearance, AppearanceKey), (Gnome, GnomeKey) })
            {
                // A desktop may offer only one of the two keys.
                try { Apply(space, key, await ReadAsync(bus, space, key).ConfigureAwait(false)); }
                catch (DBusExceptionBase error) { Console.Error.WriteLine($"reduce-motion: {space} {key}: {error.Message}"); }
            }
        }
        catch (Exception error) { Console.Error.WriteLine("reduce-motion: the OS setting cannot be read: " + error.Message); }
    }

    private static Task<VariantValue> ReadAsync(DBusConnection bus, string space, string key)
    {
        using var writer = bus.GetMessageWriter();
        writer.WriteMethodCallHeader(Service, Path, Interface, "ReadOne", "ss");
        writer.WriteString(space); writer.WriteString(key);
        return bus.CallMethodAsync(writer.CreateMessage(), (message, _) => message.GetBodyReader().ReadVariantValue(), null);
    }
}
