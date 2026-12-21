#Requires -Version 7.0
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$taskInstall = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs\BellTeam'))
$taskExpectedParent = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs'))
if ([IO.Path]::GetDirectoryName($taskInstall) -ne $taskExpectedParent -or [IO.Path]::GetFileName($taskInstall) -ne 'BellTeam') { throw 'BellTeamの導入先を特定できません。' }
$taskExe = Join-Path $taskInstall 'BellTeam.exe'
if (Get-CimInstance Win32_Process -Filter "Name='BellTeam.exe'" | Where-Object { $_.ExecutablePath -eq $taskExe }) { throw 'BellTeamを閉じてからアンインストールしてください。' }
$taskShare = Join-Path $taskInstall 'register-windows-share-target.ps1'
if (Test-Path -LiteralPath $taskShare) {
    try { & $taskShare -Unregister }
    catch { throw "共有先の登録を外せませんでした（管理者の確認を断った場合を含む）。BellTeamはまだ削除していません。もう一度アンインストールを実行してください。理由: $($_.Exception.Message)" }
}
$taskFirewall = Join-Path $taskInstall 'register-windows-firewall.ps1'
if (Test-Path -LiteralPath $taskFirewall) {
    try { & $taskFirewall -Exe $taskExe -Remove }
    catch { Write-Warning 'ファイアウォールの規則（BellTeam）を外せませんでした。残しても害はありません。必要なら管理者のPowerShellで Remove-NetFirewallRule -DisplayName BellTeam を実行してください。' }
}
$taskMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'BellTeam.lnk'
if (Test-Path -LiteralPath $taskMenu) { Remove-Item -LiteralPath $taskMenu }
$taskRegistry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BellTeam'
if (Test-Path -LiteralPath $taskRegistry) { Remove-Item -LiteralPath $taskRegistry }
if (Test-Path -LiteralPath $taskInstall) { Remove-Item -LiteralPath $taskInstall -Recurse -Force }
Write-Output 'BellTeamを削除しました。接続先・窓・通知の設定とログイン情報は、このPCのLocalAppData\BellTeamに保持しています。'
