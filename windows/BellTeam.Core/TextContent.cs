using System.Text.RegularExpressions;

namespace BellTeam.Core;

public static class TextContent
{
    // src/reply-reference.mjs plainQuoteText, rule for rule (conversation reply.md "The quote while the reply is being written").
    private static readonly (Regex Mark, string With)[] QuoteMarks = new (string, string)[]
    {
        (@"^[ \t]*(`{3,}|~{3,})[^\n]*$", "\0"), (@"^\x00\n?", ""),
        (@"!\[([^\]\n]*)\]\([^)\n]*\)", "$1"), (@"\[([^\]\n]+)\]\([^)\n]*\)", "$1"),
        (@"^[ \t]*#{1,6}[ \t]+", ""), (@"^(?:[ \t]*>[ \t]?)+", ""), (@"^[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]+", ""),
        (@"`+([^`\n]+)`+", "$1"), (@"(\*\*|__)(?=\S)(.+?)(?<=\S)\1", "$2"), (@"~~(?=\S)(.+?)(?<=\S)~~", "$1"),
        (@"(?<![A-Za-z0-9_*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![A-Za-z0-9_*])", "$1"), (@"(?<![A-Za-z0-9_])_(?=\S)([^_\n]+?)(?<=\S)_(?![A-Za-z0-9_])", "$1"),
        // A selection can cut a span: a mark left without its partner goes, code-like stars stay.
        (@"(?<![\x21-\x7e])(?:\*\*|~~|__)(?=[^\s\/.*()\[\]{}<>~_])", ""), (@"(?<=[^\s\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])(?:\*\*|~~|__)(?![A-Za-z0-9_*~])", ""),
        (@"(?<![\x21-\x7e])\*(?=[^\s*.\/])", ""),
    }.Select(rule => (new Regex(rule.Item1, RegexOptions.Multiline), rule.Item2)).ToArray();
    public static string PlainQuote(string value) => QuoteMarks.Aggregate(value, (text, rule) => rule.Mark.Replace(text, rule.With));
    public static string Normalize(string value) => value.Replace("\r\n", "\n").Replace('\r', '\n');
}
