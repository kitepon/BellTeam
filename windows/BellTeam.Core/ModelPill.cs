namespace BellTeam.Core;

// members/profiles.md "Model pill display label": the model name on the chat composer's pill. Shared by Windows, Linux and Android.
public static class ModelPill
{
    // "" when the model is unset (each app words that itself). In fallback the configured label is never used.
    public static string Name(Bot bot) => bot.ActiveFallback is { } fallback
        ? Pick(fallback.ModelLabel, fallback.Model)
        : Pick(bot.ModelLabel, bot.Model);

    private static string Pick(string? label, string model) => model.Length == 0 || string.IsNullOrWhiteSpace(label) ? model : label;
}
