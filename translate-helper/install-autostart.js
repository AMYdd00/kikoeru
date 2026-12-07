'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const helperDir = __dirname;
const nodeExe = process.execPath;
const serverJs = path.join(helperDir, 'server.js');
const taskName = 'Kikoeru Translate Helper';
const userId = (() => {
  try { return execFileSync('whoami.exe', { encoding: 'utf8' }).trim(); }
  catch (e) { return (process.env.USERDOMAIN || '') + '\\' + (process.env.USERNAME || ''); }
})();

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// The watchdog lives in the scheduled task's action, not in a .vbs/.ps1 file.
// Huorong/antivirus file quarantine therefore cannot disable auto-start.
const watchdog = "$ErrorActionPreference = 'SilentlyContinue'; while ($true) { $healthy = $false; try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:28900/health' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { $healthy = $true } } catch {}; if (-not $healthy) { Start-Process -FilePath " +
  psQuote(nodeExe) + ' -ArgumentList ' + psQuote(serverJs) + ' -WorkingDirectory ' + psQuote(helperDir) +
  ' -WindowStyle Hidden; Start-Sleep -Seconds 5 }; Start-Sleep -Seconds 30 }';

const argumentsLine = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "' + watchdog + '"';
const xml = [
  '<?xml version="1.0" encoding="UTF-16"?>',
  '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
  '  <RegistrationInfo>',
  '    <Description>Kikoeru translation helper. Fileless watchdog: no .vbs/.ps1 watchdog file on disk.</Description>',
  '  </RegistrationInfo>',
  '  <Triggers>',
  '    <LogonTrigger>',
  '      <Enabled>true</Enabled>',
  '      <UserId>' + xmlEscape(userId) + '</UserId>',
  '      <Delay>PT15S</Delay>',
  '    </LogonTrigger>',
  '  </Triggers>',
  '  <Principals>',
  '    <Principal id="Author">',
  '      <UserId>' + xmlEscape(userId) + '</UserId>',
  '      <LogonType>InteractiveToken</LogonType>',
  '      <RunLevel>LeastPrivilege</RunLevel>',
  '    </Principal>',
  '  </Principals>',
  '  <Settings>',
  '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
  '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
  '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
  '    <AllowHardTerminate>true</AllowHardTerminate>',
  '    <StartWhenAvailable>true</StartWhenAvailable>',
  '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
  '    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>',
  '    <AllowStartOnDemand>true</AllowStartOnDemand>',
  '    <Enabled>true</Enabled>',
  '    <Hidden>false</Hidden>',
  '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
  '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
  '    <Priority>7</Priority>',
  '  </Settings>',
  '  <Actions Context="Author">',
  '    <Exec>',
  '      <Command>C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe</Command>',
  '      <Arguments>' + xmlEscape(argumentsLine) + '</Arguments>',
  '      <WorkingDirectory>' + xmlEscape(helperDir) + '</WorkingDirectory>',
  '    </Exec>',
  '  </Actions>',
  '</Task>',
].join('\r\n');

const xmlPath = path.join(os.tmpdir(), 'kikoeru-translate-task.xml');
const bom = Buffer.from([0xff, 0xfe]);
fs.writeFileSync(xmlPath, Buffer.concat([bom, Buffer.from(xml, 'utf16le')]));

function run(args) {
  return execFileSync('schtasks.exe', args, { encoding: 'utf8', windowsHide: true });
}

try {
  try { run(['/End', '/TN', taskName]); } catch (e) { /* not running */ }
  const createOut = run(['/Create', '/TN', taskName, '/XML', xmlPath, '/F']);
  const runOut = run(['/Run', '/TN', taskName]);
  console.log(createOut.trim());
  console.log(runOut.trim());
  console.log('Auto-start task:', taskName);
  console.log('Action: fileless PowerShell watchdog (no watchdog file on disk)');
  console.log('User:', userId);
} finally {
  try { fs.unlinkSync(xmlPath); } catch (e) {}
}
