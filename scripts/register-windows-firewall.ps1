#Requires -Version 7.0
<#
Allows BellTeam.exe to receive the phone's reply on the local network (the QR sign-in and the Approval Box child join listen on a random TCP port on the LAN). Without an inbound allow rule Windows Firewall drops
the phone's connection (proven on fox 2026-12-21: no rule = probe from another LAN host times out, Private-profile allow rule = connects at once). The rule is for this exe on Private networks only, never Public.
One UAC prompt; already present = no prompt. -Remove deletes the rule (uninstall).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Exe,
    [switch]$Remove
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$taskName = 'BellTeam'
$taskRules = @(Get-NetFirewallRule -DisplayName $taskName -ErrorAction SilentlyContinue)
function Test-Current { $taskRules | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and $_.Profile -eq 'Private' -and ($_ | Get-NetFirewallApplicationFilter).Program -eq $Exe } }
if ($Remove) { if (!$taskRules) { return }; $taskCommand = "Remove-NetFirewallRule -DisplayName '$taskName'" }
else {
    if (Test-Current) { return }
    $taskCommand = "Get-NetFirewallRule -DisplayName '$taskName' -ErrorAction SilentlyContinue | Remove-NetFirewallRule; New-NetFirewallRule -DisplayName '$taskName' -Direction Inbound -Action Allow -Protocol TCP -Program '$($Exe.Replace("'", "''"))' -Profile Private | Out-Null"
}
if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Invoke-Expression $taskCommand; return }
$taskProcess = Start-Process pwsh -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile', '-Command', "`$ErrorActionPreference='Stop'; $taskCommand"
if ($taskProcess.ExitCode -ne 0) { throw "ファイアウォールの規則を変更できませんでした（終了コード $($taskProcess.ExitCode)）。" }
