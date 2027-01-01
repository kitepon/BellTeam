using Android.App;
using Android.Content;
using Android.Content.PM;
using Android.OS;
using Android.Views;
using Avalonia.Android;
using BellTeam.Core;

namespace BellTeam.Android;

[IntentFilter(new[] { Intent.ActionView }, Categories = new[] { Intent.CategoryDefault, Intent.CategoryBrowsable }, DataScheme = "https", DataHost = "login-billing.kitepon.dev", DataPathPrefix = "/join/dev.kitepon.bellbot", AutoVerify = true)]
[IntentFilter(new[] { Intent.ActionSend }, Categories = new[] { Intent.CategoryDefault }, DataMimeType = "text/plain")]
[Activity(Label = "BellTeam", Theme = "@style/Theme.AppCompat.Light.NoActionBar", MainLauncher = true, LaunchMode = LaunchMode.SingleTop, WindowSoftInputMode = SoftInput.AdjustResize, ConfigurationChanges = ConfigChanges.Orientation | ConfigChanges.ScreenSize | ConfigChanges.UiMode | ConfigChanges.ScreenLayout | ConfigChanges.SmallestScreenSize | ConfigChanges.Keyboard | ConfigChanges.KeyboardHidden | ConfigChanges.Navigation | ConfigChanges.Density)]
public class MainActivity : AvaloniaMainActivity
{
    public static MainActivity Current { get; private set; } = null!;
    // Every touch of the window, before the views see it: the shell tells from it what a back gesture closed.
    internal static Action<MotionEvent>? Touched;
    public override bool DispatchTouchEvent(MotionEvent? e) { if (e is not null) Touched?.Invoke(e); return base.DispatchTouchEvent(e); }
    protected override void OnCreate(Bundle? savedInstanceState)
    {
        // The saved in-app language applies before any text is built; a broken settings file leaves the OS language (the settings page shows the reason).
        try { AppLanguage.Start(new SettingsStore(SettingsStore.UserDirectory).Load().Language); } catch (Exception error) when (error is IOException or System.Text.Json.JsonException or InvalidDataException or ArgumentException) { Console.Error.WriteLine(error.Message); }
        Current = this; base.OnCreate(savedInstanceState);
        // login-billing 1.60: on a phone a join code can be opened in the parent app that is on this same phone (Approval Box's App Link).
        BellTeam.Linux.JoinCodeView.OpenOnThisPhone = link => StartActivity(new Intent(Intent.ActionView, global::Android.Net.Uri.Parse(link)));
        PushChannel.Ensure(this); PushRouter.Accept(Intent); JoinLink.Accept(Intent); ShareIntake.Accept(Intent);
        // login-billing duties: before the activity starts. The local form asks for local network access where Android requires it (contract 1.36); Approval Box's own child-join form asks the same.
        AccountStore.Local?.RegisterLocalNetwork(this); AndroidApprovalBoxDevice.RegisterLocalNetwork(this);
    }
    // Android 13+ asks before showing any notification; the shell asks once the account gate is passed (F18), not when the app opens.
    public void AskNotificationPermission()
    {
        if (Build.VERSION.SdkInt >= BuildVersionCodes.Tiramisu && CheckSelfPermission(global::Android.Manifest.Permission.PostNotifications) != Permission.Granted) RequestPermissions([global::Android.Manifest.Permission.PostNotifications], 1);
    }
    protected override void OnNewIntent(Intent? intent) { base.OnNewIntent(intent); PushRouter.Accept(intent); JoinLink.Accept(intent); ShareIntake.Accept(intent); }
    protected override void OnResume() { base.OnResume(); PushRouter.Foreground = true; AccountStore.NoteForeground(); Avalonia.Threading.Dispatcher.UIThread.Post(() => _ = PushRegistration.Workspace?.Invoke()?.ResumeListeningAsync()); BellTeam.Linux.SystemMotion.NotifyChanged(); }
    // F16: no event stream while the app is in the background; push delivers messages, resume reads the list again.
    protected override void OnPause() { PushRouter.Foreground = false; PushRegistration.Workspace?.Invoke()?.PauseListening(); base.OnPause(); }
}
