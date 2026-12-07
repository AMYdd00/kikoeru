'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const helperDir = __dirname;
const nodeExe = process.execPath;
const watchdogJs = path.join(helperDir, 'watchdog.js');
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

// Use a normal Node watchdog task instead of an inline PowerShell loop.
// The previous PowerShell action used Invoke-WebRequest + Start-Process, which
// some antivirus heuristics classify as a downloader/loader.
const xml = [
  '<?xml version="1.0" encoding="UTF-16"?>',
  '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
  '  <RegistrationInfo>',
  '    <Description>Kikoeru translation helper. Node.js watchdog, no PowerShell or .ps1 file.</Description>',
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
  '    <Hidden>true</Hidden>',
  '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
  '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
  '    <Priority>7</Priority>',
  '    <RestartOnFailure>',
  '      <Interval>PT1M</Interval>',
  '      <Count>999</Count>',
  '    </RestartOnFailure>',
  '  </Settings>',
  '  <Actions Context="Author">',
  '    <Exec>',
  '      <Command>' + xmlEscape(nodeExe) + '</Command>',
  '      <Arguments>"' + xmlEscape(watchdogJs) + '"</Arguments>',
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
  console.log('Action: Node.js watchdog (no PowerShell, no .ps1)');
  console.log('Watchdog:', watchdogJs);
  console.log('User:', userId);
} finally {
  try { fs.unlinkSync(xmlPath); } catch (e) {}
}
