using System.Runtime.CompilerServices;

namespace BellTeam.Linux;

// The app keeps its settings and sign-in record under XDG_DATA_HOME. Without this the tests read, and could write, the ones of whoever runs them.
internal static class TestDataHome
{
    [ModuleInitializer]
    internal static void Use()
    {
        var home = Directory.CreateTempSubdirectory("bellteam-test-data-").FullName;
        Environment.SetEnvironmentVariable("XDG_DATA_HOME", home);
        AppDomain.CurrentDomain.ProcessExit += (_, _) => { try { Directory.Delete(home, recursive: true); } catch (IOException) { } };
    }
}
