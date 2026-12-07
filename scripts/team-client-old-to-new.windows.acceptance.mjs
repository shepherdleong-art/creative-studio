// Windows acceptance. Pass an archived install and a trusted loopback TLS certificate/key.
// The packaged old/new clients, launcher and independent updater run as separate native processes.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { signUpdateManifest, verifyUpdateManifest } from '../dist-desktop/client/update-package.js';

assert.equal(process.platform, 'win32', '需要 Windows 桌面会话');
function argument(name) {
  const index = process.argv.indexOf(name);
  assert.ok(index >= 0 && process.argv[index + 1], '缺少 ' + name);
  return path.resolve(process.argv[index + 1]);
}
const old = argument('--old-install');
const tlsCert = argument('--tls-cert');
const tlsKey = argument('--tls-key');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const oldPointer = json(path.join(old, 'current.json'));
const platform = { platform: 'win32', arch: process.arch };
const original = verifyUpdateManifest(oldPointer.manifest, fs.readFileSync(path.join(old, 'update-public-key.pem'), 'utf8'), {
  ...platform, trustedOrigins: [json(path.join(old, 'client-config.json')).serverOrigin],
});
assert.equal(original.releaseId, oldPointer.releaseId);
assert.equal(path.normalize(oldPointer.directory), path.join('versions', original.releaseId));
const archivedZip = path.join(old, 'updates', original.releaseId + '.zip');
assert.equal(createHash('sha256').update(fs.readFileSync(archivedZip)).digest('hex'), original.sha256);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'team-upgrade-native-'));
const install = path.join(scratch, 'installed');
const nextBuild = path.join(scratch, 'candidate');
const state = path.join(install, 'client-state');
const repo = path.resolve(import.meta.dirname, '..');
const candidateId = 'acceptance-' + randomUUID();
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const observations = { pages: 0, zipRequests: 0, manifestRequests: 0, preservedCookie: false };
let origin;
let newPid;
let oldPid;
let launcher;
const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>团队更新验收</title>
<label>工号<input aria-label="工号"></label><label>密码<input type="password" aria-label="密码"></label>
<button id="update">一键更新</button>
<script>
document.querySelector('#update').onclick = async () => {
  const result = await window.desktopBridge.installClientUpdate();
  document.title = result.started ? '更新中' : '安装未启动';
};
fetch('/observed-page', {method:'POST'}).then(() => { document.cookie = 'acceptanceSeen=1; Secure; SameSite=Strict; Max-Age=86400; path=/'; });
</script></html>`;
const server = https.createServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, (req, res) => {
  const send = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
  if (req.url === '/api/team/client-capabilities') return send({ deploymentId: 'isolated-acceptance', apiVersion: 1,
    supportedClientRange: '*', maintenance: false, compatible: true,
    update: { manifestUrl: origin + '/client-updates/current.manifest.json' },
    uploadConstraints: { partSize: 1048576, maxFilesPerBatch: 10, maxFileSize: 10485760 } });
  if (req.url === '/api/team/auth/session') return send({ authenticated: false });
  if (req.url === '/client-updates/current.manifest.json') {
    observations.manifestRequests++;
    return send(json(path.join(nextBuild, 'updates', candidateId + '.manifest.json')));
  }
  if (req.url === '/client-updates/' + candidateId + '.zip') {
    observations.zipRequests++;
    const zip = path.join(nextBuild, 'updates', candidateId + '.zip');
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(zip).size });
    return fs.createReadStream(zip).pipe(res);
  }
  if (req.url === '/observed-page') {
    observations.pages++;
    if (req.headers.cookie?.includes('acceptanceSeen=1')) observations.preservedCookie = true;
    return send({});
  }
  if (req.url.startsWith('/api/')) { res.writeHead(404); return res.end(); }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(page);
});
function ps(script, args = {}) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from("$ErrorActionPreference='Stop'\n" + script,'utf16le').toString('base64')],
    { env: { ...process.env, ...args }, windowsHide: true, encoding: 'utf8', timeout: 20000 });
}
function visibleLoginWindow(pid) {
  return ps(`$p=Get-Process -Id ([int]$env:TEST_WINDOW_PID)
Add-Type 'using System;using System.Runtime.InteropServices;public class NativeWindow{[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);}'
if(-not [NativeWindow]::IsWindowVisible($p.MainWindowHandle)){exit 1}
Add-Type -AssemblyName UIAutomationClient
$root=[Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
foreach($name in @('工号','密码')){
  $condition=[Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$name),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit))
  if(-not $root.FindFirst([Windows.Automation.TreeScope]::Descendants,$condition)){exit 1}
}`,
  { TEST_WINDOW_PID: String(pid) }).status === 0;
}
async function until(name, check, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    let value;
    try { value = check(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (value) return value;
    await delay(150);
  }
  throw new Error('等待超时 ' + name + ' ' + JSON.stringify(observations));
}
const healthFile = path.join(state, 'run/client-health.json');
const copy = (src, dst) => fs.cpSync(src, dst, { recursive: true });
function launchClient() {
  launcher = spawn(process.env.ComSpec, ['/d', '/c', 'start-client.cmd'], {
    cwd: install, windowsHide: true, stdio: 'ignore' });
  launcher.on('error', error => console.error('启动器错误', error.message));
}
function exited(pid) {
  try { process.kill(pid, 0); return false; } catch (error) {
    if (error.code === 'ESRCH') return true;
    throw error;
  }
}
function resign(manifest, packageUrl) {
  const { signature, ...payload } = manifest;
  return signUpdateManifest({ ...payload, packageUrl }, privateKey);
}
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = 'https://127.0.0.1:' + server.address().port;
  execFileSync(process.execPath, ['scripts/build-team-client.mjs', '--electron-dist', path.join(old, 'runtime'),
    '--output', nextBuild, '--release-id', candidateId, '--direct-connection'], {
    cwd: repo, windowsHide: true, stdio: 'inherit', env: { ...process.env,
      CREATIVE_STUDIO_SERVER_ORIGIN: origin, CREATIVE_STUDIO_CLIENT_UPDATE_BASE_URL: origin + '/client-updates/',
      CREATIVE_STUDIO_CLIENT_PUBLIC_KEY: publicPem,
      CREATIVE_STUDIO_CLIENT_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) },
  });
  // Seed an installed copy from the verified, unmodified old ZIP. Only the fixture origin
  // and signing identity differ. No employee state, signing secrets or live services are used.
  fs.mkdirSync(install);
  for (const file of ['launcher.mjs', 'start-client.cmd', 'helper']) copy(path.join(old, file), path.join(install, file));
  fs.symlinkSync(path.join(old, 'runtime'), path.join(install, 'runtime'), 'junction');
  const { extractZipSafely } = await import('../dist-desktop/client/safe-zip.js');
  extractZipSafely(archivedZip, path.join(install, oldPointer.directory));
  fs.writeFileSync(path.join(install, 'update-public-key.pem'), publicPem);
  writeJson(path.join(install, 'current.json'), { ...oldPointer, manifest: resign(original, origin + '/client-updates/old.zip') });
  writeJson(path.join(install, 'client-config.json'), { serverOrigin: origin, connectionMode: 'direct' });
  fs.mkdirSync(path.join(state, 'downloads'), { recursive: true });
  fs.mkdirSync(path.join(state, 'run'));
  writeJson(path.join(state, 'state.json'), { schemaVersion: 1 });
  fs.writeFileSync(path.join(state, 'downloads/keep.txt'), 'old download');
  launchClient();
  const oldHealth = await until('旧客户端健康', () => {
    assert.ok(launcher.exitCode === null || launcher.exitCode === 0, '旧启动器退出失败');
    return json(healthFile);
  });
  oldPid = oldHealth.pid;
  assert.equal(oldHealth.releaseId, original.releaseId);
  assert.ok(oldHealth.healthy);
  await until('旧客户端显示工作台', () => observations.pages && visibleLoginWindow(oldPid));
  const action = ps(`Add-Type -AssemblyName UIAutomationClient
$p=Get-Process -Id ([int]$env:TEST_WINDOW_PID)
$root=[Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
$condition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,'一键更新')
for($i=0;$i -lt 40;$i++){
  $button=$root.FindFirst([Windows.Automation.TreeScope]::Descendants,$condition)
  if($button){$button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke(); exit 0}
  Start-Sleep -Milliseconds 200
}
exit 2`, { TEST_WINDOW_PID: String(oldPid) });
  assert.equal(action.status, 0, '旧客户端原生窗口中无法点击一键更新 ' + action.stderr);
  const journalFile = path.join(install, 'updates', candidateId + '.json');
  const jobs = path.join(install, 'updates/jobs');
  await until('独立助手提交新版', () => {
    for (const name of fs.readdirSync(jobs).filter(name => name.endsWith('.result.json'))) {
      const result = json(path.join(jobs, name));
      assert.equal(result.status, 'committed', result.phase + ' ' + result.message);
    }
    return json(journalFile).committed;
  });
  const health = json(healthFile);
  newPid = health.pid;
  assert.equal(health.releaseId, candidateId);
  assert.ok(health.healthy && newPid !== oldPid);
  const installed = json(path.join(install, 'current.json'));
  assert.equal(installed.releaseId, candidateId);
  assert.equal(verifyUpdateManifest(installed.manifest, publicPem, { ...platform, trustedOrigins: [origin] }).releaseId, candidateId);
  await until('新版显示工作台并复用 Cookie', () => observations.pages >= 2 && observations.preservedCookie && visibleLoginWindow(newPid));
  assert.ok(exited(oldPid), '旧客户端进程应已退出');
  const gate = await until('传输门禁恢复', () => { const g = json(path.join(state, 'run/transfer-gate.json')); return g.blocked === false && g; });
  const job = json(path.join(jobs, gate.jobId + '.json'));
  assert.equal(job.currentPid, oldPid);
  for (const suffix of ['.pause-ack', '.stop-request', '.resume-request']) assert.ok(fs.existsSync(path.join(jobs, gate.jobId + suffix)));
  assert.equal((await until('助手结果', () => json(path.join(jobs, gate.jobId + '.result.json')))).status, 'committed');
  const closed = ps(`$p=Get-Process -Id ([int]$env:TEST_WINDOW_PID)
if(-not $p.CloseMainWindow()){exit 1}`, { TEST_WINDOW_PID: String(newPid) });
  assert.equal(closed.status, 0, '新版窗口无法正常关闭');
  await until('新版正常退出', () => exited(newPid));
  launchClient();
  const restarted = await until('稳定启动器再次启动新版并显示登录控件', () => {
    const h = json(healthFile);
    return h.pid !== newPid && h.releaseId === candidateId && h.healthy && observations.pages >= 3
      && visibleLoginWindow(h.pid) && h;
  });
  assert.equal(observations.zipRequests, 1);
  assert.equal(fs.readFileSync(path.join(state, 'downloads/keep.txt'), 'utf8'), 'old download');
  console.log(JSON.stringify({ result: 'PASS', oldRelease: original.releaseId, newRelease: candidateId,
    oldPid, newPid, oldSha256: original.sha256, newSha256: installed.manifest.sha256,
    restartPid: restarted.pid, loginControlsVisible: true, nativeWindowsVisible: true, healthCommitted: true, transferGateReopened: true, ...observations }));
} catch (error) {
  console.error('升级验收失败', error.message, observations);
  throw error;
} finally {
  if (launcher && launcher.exitCode === null) launcher.kill();
  // Only close GUI processes whose executable belongs to this temporary install.
  ps(`$base=[IO.Path]::GetFullPath($env:TEST_INSTALL_ROOT)+'\\versions\\'
  Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and $_.Path.StartsWith($base,[StringComparison]::OrdinalIgnoreCase) -and $_.MainWindowHandle -ne 0
  } | ForEach-Object { [void]$_.CloseMainWindow() }
  Start-Sleep -Seconds 2
  Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and $_.Path.StartsWith($base,[StringComparison]::OrdinalIgnoreCase)
  } | Stop-Process -Force`, { TEST_INSTALL_ROOT: install });
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await delay(2000);
  const runtimeLink = path.join(install, 'runtime');
  if (fs.existsSync(runtimeLink) && fs.lstatSync(runtimeLink).isSymbolicLink()) fs.unlinkSync(runtimeLink);
  assert.equal(path.dirname(scratch), path.resolve(os.tmpdir()));
  assert.ok(path.basename(scratch).startsWith('team-upgrade-native-'));
  await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
}
