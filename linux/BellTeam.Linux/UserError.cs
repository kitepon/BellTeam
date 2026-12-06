using System.Text.RegularExpressions;

namespace BellTeam.Linux;

// F22: a banner shows our own Japanese sentence; the English text of a .NET or network exception is never put in front of the person (the same rule as the Windows UserError).
internal static partial class UserError
{
    public static string Text(Exception error) => error.Message is { Length: > 0 } text && Japanese().IsMatch(text) ? text : LinuxStrings.Audit_GenericError;
    [GeneratedRegex(@"[\u3040-\u30ff\u4e00-\u9fff]")] private static partial Regex Japanese();
}
