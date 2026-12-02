#!/usr/bin/env node
/**
 * 把小易的 DSH 总管装到本机 DSH。
 *
 * 默认只做预检，不动任何文件：
 *   node scripts/install-steward.mjs
 *
 * 真正安装：
 *   node scripts/install-steward.mjs --apply
 *
 * 安装会：
 * 1. 把 Host 模块复制到 ~/.dsh/owner-dsh-bridge/personal-v20/；
 * 2. 把 QQ 侧模块复制到 ~/.dsh/owner-dsh-bridge/；
 * 3. 把 desktop profile 的 owner-dsh 插件入口从 personal-v19 指向 personal-v20；
 * 4. 备份被改动的文件，写一份 steward-install.json 供回滚。
 *
 * 可选：
 *   --restart   安装后重启 launchd 里的 QQ 机器人（com.icewind.qqbot）
 *   --verify    安装后通过 unix socket 请求 /steward/status
 *   --rollback  回到安装前的状态
 */

import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, '../plugins/owner-dsh');
const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const rollback = args.has('--rollback');
const verifyAfter = args.has('--verify');
const restart = args.has('--restart');

const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
const bridgeDir = join(dshHome, 'owner-dsh-bridge');
const profileName = process.env.QQBOT_PROFILE_NAME || 'desktop';
const profileConfig = join(dshHome, 'profiles', profileName, 'cordis.patch.yml');
const configuredVersion = String(process.env.STEWARD_VERSION ?? '').replace(/[^a-z0-9]/giu, '');
const currentVersion = (() => {
  try { return /personal-v(\d+)/u.exec(readFileSync(profileConfig, 'utf8'))?.[1]; } catch { return undefined; }
})();
const targetVersion = configuredVersion || (currentVersion ? `v${Number(currentVersion) + 1}` : 'v1');
if (!/^v\d+$/u.test(targetVersion)) fail(`STEWARD_VERSION 只能是 v 加数字，收到：${targetVersion}`);
const versionDir = join(bridgeDir, `personal-${targetVersion}`);
const statePath = join(bridgeDir, 'steward-install.json');
const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
const backupDir = join(bridgeDir, `steward-backup-${stamp}`);

const hostFiles = [
  'index.js',
  'steward.mjs',
  'task-center.mjs',
  'owner-sessions.mjs',
  'member-files.mjs',
  'member-preset.mjs',
  'personal-access.mjs',
  'personal-profile.mjs',
  'access.mjs',
  'task-shell.mjs',
  'workspace-label.mjs',
];
const optionalHostFiles = ['profile-documents.mjs'];
const qqFiles = [
  ['qq.js', 'qq.mjs'],
  ['qq-owner-actions.mjs', 'qq-owner-actions.mjs'],
  ['qq-steward.mjs', 'qq-steward.mjs'],
  ['qq-work.mjs', 'qq-work.mjs'],
  ['qq-task-chat.mjs', 'qq-task-chat.mjs'],
  ['qq-task-center.mjs', 'qq-task-center.mjs'],
  ['workspace-label.mjs', 'workspace-label.mjs'],
  ['access.mjs', 'access.mjs'],
  ['task-shell.mjs', 'task-shell.mjs'],
];

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`✖ ${message}\n`);
  process.exit(1);
}

function read(path) {
  return readFileSync(path, 'utf8');
}

function writeAtomic(path, text, mode) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, text, { mode: mode ?? 0o600 });
  renameSync(temporary, path);
}

function backup(path, relative) {
  if (!existsSync(path)) return undefined;
  const target = join(backupDir, relative);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(path, target);
  chmodSync(target, 0o600);
  return target;
}

function ensurePrivateDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory()) fail(`${path} 不是目录`);
  if ((stat.mode & 0o077) !== 0) {
    try { chmodSync(path, 0o700); } catch { fail(`${path} 权限不是 0700，且无法自动修正`); }
  }
}

function patchProfileConfig({ toVersion }) {
  if (!existsSync(profileConfig)) fail(`找不到 desktop profile 配置：${profileConfig}`);
  const original = read(profileConfig);
  if (!/qqbot-owner-dsh-personal-v\d+/u.test(original)) {
    fail('desktop profile 里没有找到 owner-dsh 插件入口（qqbot-owner-dsh-personal-vN）');
  }
  const next = original
    .replaceAll(/qqbot-owner-dsh-personal-v\d+/gu, `qqbot-owner-dsh-personal-${toVersion}`)
    .replaceAll(/\/personal-v\d+\/index\.js/gu, `/personal-${toVersion}/index.js`);
  return { original, next, changed: next !== original };
}

function installHost() {
  ensurePrivateDirectory(versionDir);
  for (const file of hostFiles) {
    const source = join(pluginRoot, file);
    if (!existsSync(source)) fail(`缺少 Host 模块：${source}`);
    copyFileSync(source, join(versionDir, file));
    chmodSync(join(versionDir, file), 0o600);
  }
  for (const file of optionalHostFiles) {
    const source = join(pluginRoot, file);
    if (existsSync(source)) {
      copyFileSync(source, join(versionDir, file));
      chmodSync(join(versionDir, file), 0o600);
    } else if (existsSync(join(bridgeDir, file))) {
      copyFileSync(join(bridgeDir, file), join(versionDir, file));
      chmodSync(join(versionDir, file), 0o600);
    }
  }
}

function installQq() {
  ensurePrivateDirectory(bridgeDir);
  for (const [sourceName, targetName] of qqFiles) {
    const source = join(pluginRoot, sourceName);
    if (!existsSync(source)) fail(`缺少 QQ 模块：${source}`);
    const target = join(bridgeDir, targetName);
    backup(target, targetName);
    copyFileSync(source, target);
    chmodSync(target, 0o600);
  }
}

function restartBot() {
  const label = 'com.icewind.qqbot';
  try {
    execFileSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${label}`], { stdio: 'inherit' });
    log(`✓ 已请求重启 ${label}`);
  } catch {
    log(`· 没能自动重启 ${label}；手动执行：launchctl kickstart -k gui/${process.getuid()}/${label}`);
  }
}

function callBridge(path) {
  return new Promise(resolvePromise => {
    const qq = JSON.parse(read(join(bridgeDir, 'qq.json')));
    const socket = qq.socket;
    if (!socket) return resolvePromise({ ok: false, error: 'qq.json 缺少 socket' });
    if (!existsSync(socket)) return resolvePromise({ ok: false, error: `socket 不存在：${socket}（桌面 DSH 可能没开或还没重载配置）` });
    const req = request({
      socketPath: socket,
      path,
      method: 'GET',
      headers: {
        'x-qq-scope': 'c2c',
        'x-qq-sender': qq.owner,
      },
      timeout: 5000,
    }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      let body;
      try { body = JSON.parse(text); } catch { body = text; }
      resolvePromise({ ok: res.statusCode === 200, code: res.statusCode, body });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', error => resolvePromise({ ok: false, error: error.message }));
    req.end();
  });
}

const callStewardStatus = () => callBridge('/steward/status');

async function verify() {
  const result = await callStewardStatus();
  if (!result.ok) {
    log(`· 总管接口暂未就绪：${result.error ?? result.code ?? 'unknown'}`);
    log('  如果桌面小易正开着，配置热重载通常几秒内完成；没完成就重开桌宠/桌面 DSH 再试。');
    return false;
  }
  log('✓ 总管接口已在线');
  log(String(result.body?.brief ?? JSON.stringify(result.body)).slice(0, 800));
  const tasks = await callBridge('/tasks/overview');
  if (tasks.ok) {
    const totals = tasks.body?.totals ?? {};
    log(`✓ 任务中心已在线：${Number(totals.workspaces ?? 0)} 个工作区 / ${Number(totals.tasks ?? 0)} 个任务（${Number(totals.running ?? 0)} 个在跑）`);
  } else {
    log(`· 任务中心暂未就绪：${tasks.error ?? tasks.code ?? 'unknown'}`);
  }
  return true;
}

function parseInstallState() {
  if (!existsSync(statePath)) return undefined;
  try { return JSON.parse(read(statePath)); } catch { return undefined; }
}

function doRollback() {
  const state = parseInstallState();
  if (!state) fail('找不到 steward-install.json，无法回滚');
  log(`回滚到 ${state.createdAt} 之前的状态…`);
  for (const [target, saved] of Object.entries(state.backups ?? {})) {
    if (saved && existsSync(saved)) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(saved, target);
      chmodSync(target, 0o600);
      log(`  恢复 ${target}`);
    }
  }
  if (state.configBackup && existsSync(state.configBackup)) {
    copyFileSync(state.configBackup, profileConfig);
    chmodSync(profileConfig, 0o600);
    log(`  恢复 ${profileConfig}`);
  }
  rmSync(statePath, { force: true });
  log('✓ 回滚完成。重新打开桌面 DSH / 重启 QQ 机器人后生效。');
}

async function main() {
  if (rollback) return doRollback();

  log('小易 · DSH 总管安装器');
  log(`  DSH_HOME      ${dshHome}`);
  log(`  profile       ${profileName}`);
  log(`  插件源         ${pluginRoot}`);
  log(`  Host 安装到    ${versionDir}`);
  log(`  QQ 安装到      ${bridgeDir}`);
  log('');

  if (!existsSync(join(pluginRoot, 'steward.mjs'))) fail(`插件源不完整：${pluginRoot}`);
  const patch = patchProfileConfig({ toVersion: targetVersion });
  log(`· profile 入口：${patch.changed ? `将指向 personal-${targetVersion}` : `已经指向 personal-${targetVersion}`}`);

  if (!apply) {
    log('');
    log('预检通过。加 --apply 才会真正写入。建议：');
    log('  node scripts/install-steward.mjs --apply --restart --verify');
    return;
  }

  ensurePrivateDirectory(bridgeDir);
  ensurePrivateDirectory(backupDir);
  const backups = {};
  const configBackup = backup(profileConfig, `profiles/${profileName}/cordis.patch.yml`);
  if (patch.changed) {
    writeAtomic(profileConfig, patch.next, 0o600);
    log(`✓ desktop profile 已指向 personal-${targetVersion}`);
  } else {
    log('· desktop profile 无需改动');
  }

  installHost();
  log(`✓ Host 模块已复制到 ${versionDir}`);
  installQq();
  log('✓ QQ 侧模块已复制');
  for (const [targetName] of qqFiles) {
    const target = join(bridgeDir, targetName);
    const saved = join(backupDir, targetName);
    if (existsSync(saved)) backups[target] = saved;
  }
  const state = {
    createdAt: new Date().toISOString(),
    dshHome, profileName, versionDir, bridgeDir,
    configBackup, backups,
  };
  writeAtomic(statePath, JSON.stringify(state, null, 2), 0o600);
  log(`✓ 安装记录：${statePath}`);

  if (restart) restartBot();
  else log(`· 需要重启 QQ 机器人才能用新的 QQ 侧总管入口：launchctl kickstart -k gui/${process.getuid()}/com.icewind.qqbot`);

  if (verifyAfter) {
    await new Promise(resolvePromise => setTimeout(resolvePromise, 3000));
    await verify();
  } else {
    log('· 加 --verify 可在安装后检查 /steward/status');
  }
}

await main();
