using Android.Content;
using Android.Webkit;

namespace BellTeam.Android;

// Hands another app one picture from the cache folder: not exported, so only the URI granted with the intent can be read.
[ContentProvider(new[] { "${applicationId}.images" }, Exported = false, GrantUriPermissions = true)]
[global::Android.App.MetaData("android.support.FILE_PROVIDER_PATHS", Resource = "@xml/image_paths")]
internal sealed class ImageFileProvider : global::AndroidX.Core.Content.FileProvider
{
    public static Task<int> OpenAsync(string file)
    {
        var context = MainActivity.Current;
        var uri = GetUriForFile(context, context.PackageName + ".images", new global::Java.IO.File(file));
        var intent = new Intent(Intent.ActionView);
        intent.SetDataAndType(uri, MimeTypeMap.Singleton!.GetMimeTypeFromExtension(Path.GetExtension(file).TrimStart('.').ToLowerInvariant()) ?? "image/*");
        intent.AddFlags(ActivityFlags.GrantReadUriPermission);
        try { context.StartActivity(intent); }
        catch (ActivityNotFoundException) { return Task.FromResult(3); } // xdg-open's "no app for this type"
        return Task.FromResult(0);
    }
}
