import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { createAccess, wireIdentity } from './access.mjs';
import { memberPreset, memberWorkspacePath, registerMemberTools } from './member-files.mjs';
import { createOwnerSessions } from './owner-sessions.mjs';
import { createSteward, StewardError } from './steward.mjs';
import { createTaskCenter, TaskCenterError } from './task-center.mjs';
import { personalAccessForProfile } from './personal-profile.mjs';

export const name = 'qqbot-owner-dsh';
export const inject = ['sessionController', 'workspaceController', 'tools', 'agents', 'llm'];

const jobIdPattern = /^[a-f0-9]{24}$/;
const identityCodePattern = /^[A-F0-9]{12}$/;
const qqIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const maxText = 3000;
const defaultJobTimeoutMs = 24 * 60 * 60_000;
const deliverableExtensions = new Set(['.pptx', '.html', '.pdf', '.md']);
const active = job => ['queued', 'running', 'cancelling'].includes(job.status);

export function taskDirectories(directory, id) {
  const base = join(directory, `task-${id.slice(0, 8)}`);
  return { base, codex: join(base, 'codex'), dsh: join(base, 'dsh') };
}

/** 主人没点名工作区时，所有委派共用的那一个任务区目录名（也是 DSH 工作区标题的一部分）。 */
export const delegationAreaName = '委派任务区';

/**
 * 未点名工作区的委派统一落在这一个目录里，只注册一个 DSH 工作区，
 * 每条任务仍占自己的 task-xxxx/ 子目录，清理时按子目录删即可。
 */
export function delegationArea(bridgeDir) {
  return join(bridgeDir, delegationAreaName);
}

/**
 * 主人点名已有 DSH 工作区时，DSH 车道直接跑在该工作区根目录；
 * 没点名时主人任务落在共用的「委派任务区」，只建一个工作区，不再每单新建；
 * 成员仍保持各自隔离目录。
 * 附件始终落在 task-xxx/dsh/input，避免把仓库根目录当附件暂存区。
 */
export function ownerLaneWorkspace(selected, directory, lanes, sharedRoot) {
  const root = selected?.owner === true
    && typeof selected.workspacePath === 'string' && selected.workspacePath !== '';
  const shared = !root && selected?.owner === true
    && typeof sharedRoot === 'string' && sharedRoot !== '';
  return {
    root,
    shared,
    dsh: root ? directory : shared ? sharedRoot : selected?.owner === true ? lanes.dsh : directory,
    attachments: root || selected?.owner === true ? lanes.dsh : directory,
  };
}

export async function collectDeliverables(directories) {
  const files = [];
  for (const directory of directories) {
    let entries;
    try {
      entries = await readdir(directory, { recursive: true, withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
      if (!deliverableExtensions.has(extname(entry.name).toLowerCase())) continue;
      const parent = typeof entry.parentPath === 'string' ? entry.parentPath : directory;
      files.push(join(parent, entry.name));
      if (files.length >= 12) return [...new Set(files)];
    }
  }
  return [...new Set(files)];
}

export function appendDeliverables(result, files) {
  if (!files.length) return result;
  const body = String(result || '已完成')
    .split('\n')
    .filter(line => !line.includes('codex-file-citation')
      && !/^\s*[-*]?\s*(?:\/Users|\/private|\/tmp)\//u.test(line))
    .join('\n')
    .trim();
  return `${body || '已完成'}\n\n文件已附加：\n${files.map(file => `- ${basename(file)}`).join('\n')}`;
}

function laneResult(job) {
  if (job?.status === 'done') return job.result || '已完成';
  if (job?.status === 'timed-out') return '超时';
  return `失败：${job?.error || '未知错误'}`;
}

export function combineLaneResults(codexJob, dshJob) {
  return `【Codex】\n${laneResult(codexJob)}\n\n【DSH】\n${laneResult(dshJob)}`;
}

function defaultSelection(ctx) {
  try {
    const service = ctx?.get?.('agentDefaultModel');
    const selection = service?.currentSelection?.();
    if (selection?.provider && selection?.model) return selection;
  } catch { /* no default model service in this composition */ }
  return undefined;
}

const workspaceStop = /(?:这个|那个|当前|我的|自己|同一|原|该|所有|全部|每个|各个|别的|其他)/u;

const cleanWorkspaceName = value => String(value ?? '')
  .replace(/^[「“"'《【]+|[」”"'》】]+$/gu, '')
  .replace(/的$/u, '')
  .trim();

function workspaceAliases(item) {
  const path = typeof item?.path === 'string' ? item.path : '';
  const title = typeof item?.title === 'string' ? item.title : '';
  return [title, path, basename(path), title.replace(/(?:工作区|项目|工程|仓库)$/u, '')]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim().toLocaleLowerCase());
}

/**
 * 任务正文里能看出来的工作区线索：「在 X 项目/工作区/工程/仓库」。
 * 返回原样字符串，交给 findWorkspace 解析；解析不了再让主人补名字。
 */
export function workspaceHintFromText(text) {
  const value = String(text ?? '');
  const named = /(?:在|去|到|进|打开|用|给|把|对)\s*[「“"'《【]?([^，,。；;：:」”"'》】\n]{1,40}?)[」”"'》】]?\s*(?:的)?\s*(?:工作区|项目|工程|仓库)/u.exec(value)?.[1];
  const cleaned = cleanWorkspaceName(named);
  return cleaned && !workspaceStop.test(cleaned) ? cleaned : undefined;
}

/**
 * 任务正文里直接写了某个工作区路径（含空格的项目名也认）。
 * 取最长的那个路径，避免父目录抢走子工作区。
 */
export function workspacePathInText(items, text) {
  const haystack = String(text ?? '').replace(/^~(?=\/)/u, homedir()).toLocaleLowerCase();
  return (Array.isArray(items) ? items : [])
    .filter(item => typeof item.path === 'string' && item.path.length > 1)
    .filter(item => haystack.includes(item.path.replace(/\/+$/u, '').toLocaleLowerCase()))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

async function findWorkspaceByText(workspaces, text, signal) {
  const stream = workspaces.follow(signal)[Symbol.asyncIterator]();
  try {
    const frame = await stream.next();
    const items = frame.value?.type === 'baseline' ? frame.value.value?.items ?? [] : [];
    return workspacePathInText(items, text);
  } finally { await stream.return?.(); }
}

async function findWorkspace(workspaces, llm, requested, signal, selection) {
  if (typeof requested !== 'string' || !requested.trim()) return;
  const stream = workspaces.follow(signal)[Symbol.asyncIterator]();
  try {
    const frame = await stream.next();
    const items = frame.value?.type === 'baseline' ? frame.value.value?.items ?? [] : [];
    const wanted = cleanWorkspaceName(requested).toLocaleLowerCase();
    if (!wanted) return;
    // 「机器人项目」「QQ 机器人工作区」去掉后缀再比一次，主人不用背准确名字。
    const bare = wanted.replace(/(?:工作区|项目|工程|仓库)$/u, '').trim();
    const exact = items.filter(item => workspaceAliases(item)
      .some(alias => alias === wanted || (bare.length > 1 && alias === bare)));
    if (exact.length === 1) return exact[0];
    // 主人直接给了工作区里的路径：按最长前缀认领，避免再问一遍「哪个工作区」。
    if (wanted.startsWith('/')) {
      const inside = items
        .filter(item => typeof item.path === 'string' && item.path)
        .filter(item => {
          const root = item.path.replace(/\/+$/u, '').toLocaleLowerCase();
          return root && (wanted === root || wanted.startsWith(`${root}/`));
        })
        .sort((a, b) => b.path.length - a.path.length);
      if (inside.length) return inside[0];
    }
    const words = (bare.length > 1 ? bare : wanted).split(/[^\p{L}\p{N}_-]+/u).filter(word => word.length > 1);
    const fuzzy = items.map(item => {
      const haystack = workspaceAliases(item).join(' ');
      return { item, score: words.filter(word => haystack.includes(word)).length };
    }).filter(entry => entry.score > 0).sort((a, b) => b.score - a.score);
    if (fuzzy.length && fuzzy[0].score > (fuzzy[1]?.score ?? 0)) return fuzzy[0].item;
    if (!llm || typeof llm.stream !== 'function' || !items.length || !selection) return;
    let output = '';
    for await (const chunk of llm.stream({
      ...selection, reasoningEffort: selection.reasoningEffort ?? 'low', maxTokens: 120,
      system: '从候选 DSH 工作区中解析用户提到的目标。只输出 JSON，例如 {"index":0}，无法确定时输出 {"index":null}。不要执行任务。',
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ requested, workspaces: items.map((item, index) => ({ index, title: item.title, path: item.path })) }) }] }],
      signal,
    })) if (chunk?.type === 'text-delta') output += chunk.text ?? '';
    const match = output.match(/\{\s*"index"\s*:\s*(\d+|null)\s*\}/);
    const index = match && match[1] !== 'null' ? Number(match[1]) : -1;
    return Number.isInteger(index) && items[index] ? items[index] : undefined;
  } finally { await stream.return?.(); }
}

function publicJob(job) {
  const { id, sessionId, status, result, progress, files, error, workspaceTitle } = job;
  return { id, sessionId, status, result, progress, files: files ?? [], error, ...(workspaceTitle && { workspaceTitle }) };
}

function assistantTextFrom(records) {
  for (let index = (records?.length ?? 0) - 1; index >= 0; index -= 1) {
    const frame = records[index];
    const event = frame?.type === 'event' ? frame.event : frame;
    if (event?.type !== 'assistant/message' || event.data?.interrupted) continue;
    const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
    const text = content.filter(part => part.type === 'text').map(part => part.text).join('').trim();
    if (text) return text;
  }
  return '';
}

async function latestJobView(sessions, job, signal) {
  if (!job?.sessionId) return { job: publicJob(job), latest: null };
  try {
    const page = await sessions.events({
      address: { kind: 'session', sessionId: job.sessionId }, maxMessages: 24,
    }, signal);
    const records = page.records ?? [];
    let assistant;
    let user;
    let seq = 0;
    let at = 0;
    for (const frame of records) {
      const event = frame?.type === 'event' ? frame.event : frame;
      const content = Array.isArray(event?.data?.message?.content)
        ? event.data.message.content.filter(part => part.type === 'text').map(part => part.text).join('').trim()
        : '';
      if (!content) continue;
      if (event.type === 'assistant/message' && !event.data?.interrupted) {
        assistant = content;
        seq = event.seq;
        at = event.time;
      } else if (event.type === 'user/message') {
        user = content;
      }
    }
    return { job: publicJob(job), latest: assistant ? { assistant, user, seq, at } : null };
  } catch {
    return { job: publicJob(job), latest: null };
  }
}

async function runJob(job, sessions, workspaceId, text, signal, agentPreset, options = {}) {
  const { sessionId, agentPreset: mounted } = await sessions.create({ workspaceId, ...(agentPreset && { agentPreset }) });
  if (agentPreset === memberPreset && mounted !== memberPreset) throw new Error('Member isolation preset unavailable');
  if (options.model?.provider && options.model?.model) {
    const agents = options.ctx?.get?.('agents');
    const agent = agents?.get?.(sessionId);
    if (agent?.model?.select) {
      await options.ctx.get('llm')?.resolveCallConfig?.(options.model);
      agent.model.select(options.model);
    }
  }
  job.sessionId = sessionId;
  await sessions.rename({ sessionId, title: `小易委派 ${job.id.slice(0, 8)}` });
  const events = sessions.observeEvent({ address: { kind: 'session', sessionId } }, signal)[Symbol.asyncIterator]();
  try {
    if ((await events.next()).value?.type !== 'ready') throw new Error('Session observer unavailable');
    signal.throwIfAborted();
    await sessions.prompt({
      requestId: `qqbot-${job.id}`, sessionId, mode: 'queue', content: [{ type: 'text', text }],
    }, signal);
    let currentTurn;
    let result = '';
    let mixed = false;
    let otherInput = false;
    for await (const frame of { [Symbol.asyncIterator]: () => events }) {
      if (frame.type !== 'event') continue;
      const { event } = frame;
      if (event.type === 'turn/start') {
        job.canCancel = false;
        currentTurn = event.data.turn;
        result = '';
        mixed = false;
        otherInput = false;
      }
      if (event.type === 'user/message' && event.data.source?.kind === 'user') {
        if (event.data.source.rpcId === `qqbot-${job.id}`) {
          job.turn = currentTurn;
          job.status = 'running';
        } else {
          otherInput = true;
        }
        mixed = otherInput;
        job.canCancel = job.turn === currentTurn && !mixed;
      }
      if (job.turn === undefined || currentTurn !== job.turn) continue;
      if (event.type === 'assistant/message' && !event.data.interrupted) {
        const content = event.data.message.content.filter(part => part.type === 'text').map(part => part.text).join('');
        if (content.trim()) result = content.trim();
      }
      if (event.type === 'turn/end') {
        job.canCancel = false;
        const reason = event.data.reason.kind;
        if (mixed) job.status = 'mixed';
        else if (reason === 'aborted') job.status = 'cancelled';
        else if (reason === 'completed' || reason === 'max-tokens') {
          job.status = result ? 'done' : 'no-result';
          const characters = Array.from(result);
          job.result = characters.length > 1200 ? characters.slice(0, 1200).join('') + '\n…完整结果请在 DSH 桌面查看。' : result;
        } else job.status = 'failed';
        return;
      }
    }
    throw new Error('Session observer closed');
  } finally {
    await events.return?.();
  }
}

export function codexArguments(directory, text, model, lastMessagePath) {
  return [
    '-C', directory, 'exec', '--sandbox', 'workspace-write', '--skip-git-repo-check',
    ...(model ? ['--model', model] : []),
    ...(lastMessagePath ? ['--output-last-message', lastMessagePath] : []),
    text,
  ];
}

async function runCodex(job, directory, text, signal, model, runner) {
  if (typeof runner === 'function') {
    job.status = 'running';
    job.progress = { stage: 'drawing', label: 'Codex 正在制作' };
    const output = await runner({ directory, text, model, signal });
    job.progress = { stage: 'done', label: '已完成，正在整理结果' };
    job.status = 'done';
    job.result = typeof output === 'string' && output.trim() ? output.trim() : '已完成';
    return;
  }
  const binary = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
  const lastMessagePath = join(directory, `.codex-last-${job.id}.txt`);
  const args = codexArguments(directory, text, model, lastMessagePath);
  job.status = 'running';
  const startedAt = Date.now();
  const progressTimer = setInterval(async () => {
    const elapsed = Date.now() - startedAt;
    let hasPptx = false;
    try {
      const entries = await readdir(directory);
      hasPptx = entries.some(name => /\.pptx$/iu.test(name));
    } catch { /* 进度扫描失败不影响 Codex */ }
    job.progress = hasPptx
      ? { stage: 'finalizing', label: '正在检查 PPTX 成品' }
      : elapsed < 8 * 60_000
        ? { stage: 'reading', label: '正在读取材料和整理结构' }
        : elapsed < 16 * 60_000
          ? { stage: 'drawing', label: '正在制作页面和图文版式' }
          : { stage: 'polishing', label: '正在打磨细节并准备导出' };
  }, 30_000);
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(binary, args, { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] });
      let result = '';
      const append = chunk => { result += chunk.toString(); if (Buffer.byteLength(result) > 256 * 1024) child.kill('SIGTERM'); };
      child.stdout.on('data', append); child.stderr.on('data', append);
      const abort = () => child.kill('SIGTERM');
      signal.addEventListener('abort', abort, { once: true });
      child.on('error', error => { signal.removeEventListener('abort', abort); reject(error); });
      child.on('close', code => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) return reject(signal.reason ?? new Error('Codex cancelled'));
        if (code !== 0) return reject(new Error(`Codex exited with ${code}: ${result.slice(-2000)}`));
        resolve(result.trim());
      });
    });
    let lastMessage = '';
    try { lastMessage = (await readFile(lastMessagePath, 'utf8')).trim(); } catch { /* use captured output */ }
    const result = lastMessage || output.trim();
    job.progress = { stage: 'done', label: '已完成，正在整理结果' };
    job.status = 'done';
    job.result = result.length > 1200 ? `…${result.slice(-1200)}\n（完整结果请在 DSH 工作区查看）` : result;
  } finally {
    clearInterval(progressTimer);
    await unlink(lastMessagePath).catch(() => {});
  }
}

async function readJsonBody(req, limit = 16_384) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) return;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { return undefined; }
}

async function readTask(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > 16_384) return;
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks));
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const backend = ['codex', 'dsh', 'both'].includes(body?.backend) ? body.backend : 'dsh';
  const model = typeof body?.model === 'string' && body.model.trim() && body.model.length <= 128
    ? body.model.trim() : undefined;
  const dshModel = body?.dshModel && typeof body.dshModel.provider === 'string'
    && typeof body.dshModel.model === 'string'
    ? { provider: body.dshModel.provider.trim().slice(0, 60), model: body.dshModel.model.trim().slice(0, 128) }
    : undefined;
  const attachments = Array.isArray(body?.attachments)
    ? body.attachments.slice(0, 8).map(item => ({
      path: typeof item?.path === 'string' ? item.path.trim() : '',
      name: typeof item?.name === 'string' ? item.name.trim().slice(0, 160) : '',
    })).filter(item => item.path.startsWith('/') && item.path.length <= 500)
    : [];
  if (text && text.length <= maxText && (body.workspace === undefined || typeof body.workspace === 'string')) {
    return { text, workspace: body.workspace, backend, ...(model && { model }), ...(dshModel && { dshModel }), ...(attachments.length && { attachments }) };
  }
}

async function stageAttachments(attachments, targetDirectory, sourceRoot) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const inputDirectory = join(targetDirectory, 'input');
  await mkdir(inputDirectory, { recursive: true, mode: 0o700 });
  const references = [];
  for (const [index, item] of attachments.entries()) {
    let source;
    try { source = await realpath(item.path); } catch { continue; }
    if (sourceRoot && source !== sourceRoot && !source.startsWith(sourceRoot + '/')) continue;
    const original = basename(item.name || source).replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/u, '_');
    const name = `${String(index + 1).padStart(2, '0')}-${original || 'image'}`;
    const destination = join(inputDirectory, name);
    try {
      const stat = await lstat(source);
      if (!stat.isFile() || stat.size > 25 * 1024 * 1024) continue;
      await copyFile(source, destination);
      references.push(`input/${name}`);
    } catch { /* one unavailable attachment must not cancel the whole task */ }
  }
  return references;
}

async function removeStaleSocket(path) {
  const previous = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!previous) return;
  if (!previous.isSocket() || previous.uid !== process.getuid()) {
    throw new Error('The owner DSH socket path is occupied by a different file');
  }

  const probe = connect({ path, signal: AbortSignal.timeout(1000) });
  try {
    await once(probe, 'connect');
    throw new Error('Another owner DSH bridge is already listening');
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
  } finally {
    probe.destroy();
  }

  const current = await lstat(path);
  if (current.dev !== previous.dev || current.ino !== previous.ino || current.ctimeMs !== previous.ctimeMs) {
    throw new Error('The owner DSH socket changed during startup');
  }
  await unlink(path);
}

export async function apply(ctx, config = {}) {
  const socket = config.socket ?? process.env.QQBOT_OWNER_DSH_SOCKET;
  const directory = config.workspace ?? process.env.QQBOT_OWNER_DSH_WORKSPACE;
  if (!socket && !directory) return;
  if (!isAbsolute(socket ?? '') || !isAbsolute(directory ?? '')) throw new Error('Configure an absolute socket and workspace path');
  const parent = await lstat(dirname(socket));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077)) {
    throw new Error('The owner DSH socket requires a private directory (0700)');
  }
  await removeStaleSocket(socket);
  const workspace = await realpath(directory);
  if (!(await lstat(workspace)).isDirectory()) throw new Error('The owner DSH workspace must be a directory');

  const bridgeDir = await realpath(dirname(socket));
  // 附件实际下载在 ~/.dsh-qqbot/media（dsh-qqbot 的 MEDIA_ROOT），
  // 不是 profile 目录；这里允许 entry 通过 mediaRoot 覆盖，默认指向真实目录。
  const mediaRoot = typeof config.mediaRoot === 'string' && config.mediaRoot
    ? config.mediaRoot
    : join(process.env.HOME ?? '', '.dsh-qqbot', 'media');
  const attachmentRoot = await realpath(mediaRoot).catch(() => undefined);
  const file = config.accessFile ?? join(bridgeDir, 'qq.json');
  const membersPath = join(bridgeDir, 'members');
  await mkdir(membersPath, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const membersRoot = await realpath(membersPath);
  const memberStat = await lstat(membersPath);
  if (membersRoot !== membersPath || !memberStat.isDirectory() || memberStat.uid !== process.getuid() || (memberStat.mode & 0o077)) {
    throw new Error('The DSH member root must be a private directory');
  }
  const personal = config.qqProfile ? personalAccessForProfile(bridgeDir, config.qqProfile,
    (await import('./profile-documents.mjs')).readProfileDocument) : undefined;
  const loadAccess = async () => createAccess(personal?.load() ?? config.access ?? JSON.parse(await readFile(file, 'utf8')));
  await loadAccess();
  registerMemberTools(ctx, membersRoot, workspace);

  const sessions = ctx.get('sessionController');
  const workspaces = ctx.get('workspaceController');
  const llm = ctx.get('llm');
  const defaultModel = defaultSelection(ctx);
  const codexRunner = typeof config.codexRunner === 'function' ? config.codexRunner : undefined;
  const lifetime = new AbortController();
  const jobs = new Map();
  const jobsFile = join(bridgeDir, 'jobs-state.json');
  const saveJobs = async () => {
    try {
      const snapshot = [...jobs.values()]
        .filter(job => job?.id && jobIdPattern.test(job.id))
        .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0))
        .slice(-64)
        .map(job => ({
          id: job.id, principal: job.principal, workspace: job.workspace,
          workspaceTitle: job.workspaceTitle, group: job.group, status: job.status,
          sessionId: job.sessionId, result: job.result, error: job.error,
          createdAt: job.createdAt, settledAt: job.settledAt, progress: job.progress,
        }));
      await writeFile(jobsFile, JSON.stringify({ savedAt: Date.now(), jobs: snapshot }), { mode: 0o600 });
    } catch { /* 会话状态落盘失败不能影响任务本身 */ }
  };
  try {
    const stored = JSON.parse(await readFile(jobsFile, 'utf8'));
    const cutoff = Date.now() - 60 * 60_000;
    for (const job of stored?.jobs ?? []) {
      if (!job?.id || !jobIdPattern.test(job.id)) continue;
      if (job.settledAt && job.settledAt < cutoff) continue;
      jobs.set(job.id, {
        ...job,
        status: ['queued', 'running', 'cancelling'].includes(job.status) ? 'failed' : job.status,
        ...( ['queued', 'running', 'cancelling'].includes(job.status)
          ? { error: '桌面进程重启，任务状态待确认', settledAt: job.settledAt ?? Date.now() } : {}),
      });
    }
  } catch { /* 第一次运行没有状态文件 */ }
  const groupIdentities = new Map();
  const ownerSessions = createOwnerSessions({
    workspaces, sessions, agents: ctx.get('agents'), dbPath: join(bridgeDir, 'watched-turns.sqlite'),
    lifetime: lifetime.signal, loadAccess, logger: ctx.logger,
    ownWorkspace: principal => memberWorkspacePath(membersRoot, principal),
  });
  const notifyDesktop = async payload => {
    const url = config.stewardNotifyUrl
      ?? process.env.QQBOT_STEWARD_NOTIFY_URL
      ?? 'http://127.0.0.1:7792/notify';
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(900),
      });
    } catch { /* 小易没开时静默，不能影响调度 */ }
  };
  const steward = config.steward === false ? undefined : createSteward({
    dbPath: config.stewardDb ?? join(bridgeDir, 'steward.sqlite'),
    sessionController: sessions,
    workspaceController: workspaces,
    agents: ctx.get('agents'),
    logger: ctx.logger,
    config: {
      tickMs: config.stewardTickMs ?? 60_000,
      maxConcurrentRuns: config.stewardMaxConcurrentRuns ?? 1,
      ...(Array.isArray(config.stewardAutoApproveTools) && { autoApproveTools: config.stewardAutoApproveTools }),
    },
    notify: async payload => {
      await notifyDesktop(payload);
    },
  });
  if (steward && config.stewardAutoStart !== false) steward.start();
  // 任务中心：所有工作区的任务进度、完成通知与「继续」入口。
  // 总管轮次和已经由 QQ 派单的任务自己有结果通知，这里跳过，避免重复播报。
  const taskCenter = config.taskCenter === false ? undefined : createTaskCenter({
    dbPath: config.taskCenterDb ?? join(bridgeDir, 'task-center.sqlite'),
    sessions,
    workspaces,
    notify: async payload => {
      await notifyDesktop(payload);
    },
    logger: ctx.logger,
    owner: async () => (await loadAccess()).recipients?.()[0]?.principal,
    exclude: sessionId => Boolean(steward?.owns(sessionId)
      || [...jobs.values()].some(job => job.sessionId === sessionId)),
    config: { tickMs: config.taskCenterTickMs ?? 15_000 },
  });
  if (taskCenter) taskCenter.start();
  const offApproval = steward && ctx.on ? ctx.on('approval/request', (request, next) => {
    try {
      const sessionId = request?.agent?.id;
      if (!steward.owns(sessionId)) return next();
      const toolName = String(request?.toolName ?? '');
      if (steward.shouldAutoApprove(sessionId, toolName)) {
        steward.recordAutoApproval(sessionId, toolName, request?.reason);
        return 'allowed-once';
      }
      steward.noteApproval(sessionId, toolName, request?.reason);
    } catch { /* 审批通知失败不能改变审批本身 */ }
    return next();
  }) : undefined;
  const offQuestion = steward && ctx.on ? ctx.on('user-questions/request', (request, next) => {
    try {
      if (steward.owns(request?.agent?.id)) steward.noteQuestion(request.agent.id, request?.questions);
    } catch { /* 同上 */ }
    return next();
  }) : undefined;

  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    const respond = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    try {
      if (req.method === 'GET' && req.url === '/health') return respond(200, { status: 'ready' });
      if (taskCenter && req.url?.startsWith('/tasks/')) {
        const actor = wireIdentity(req.headers);
        const identity = (await loadAccess()).identify(actor);
        if (!identity?.owner) return respond(403, { error: 'forbidden' });
        const owner = identity.principal;
        const path = new URL(req.url, 'http://127.0.0.1').pathname;
        try {
          if (req.method === 'GET' && path === '/tasks/overview') {
            return respond(200, await taskCenter.overview());
          }
          if (req.method === 'GET' && path === '/tasks/status') {
            return respond(200, { status: 'ok', ...taskCenter.lastTick() });
          }
          if (req.method === 'GET' && path === '/tasks/notifications') {
            return respond(200, { status: 'ok', notices: taskCenter.notifications(owner) });
          }
          if (req.method === 'POST' && path === '/tasks/ack') {
            const body = await readJsonBody(req);
            if (!body?.id) return respond(400, { error: 'invalid-body' });
            return respond(200, taskCenter.ack(owner, body.id));
          }
          if (req.method === 'POST' && path === '/tasks/continue') {
            const body = await readJsonBody(req);
            if (!body || (body.target !== undefined && typeof body.target !== 'string')
              || (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > 3000))) {
              return respond(400, { error: 'invalid-body' });
            }
            return respond(200, {
              status: 'ok',
              task: await taskCenter.continueTask({ target: body.target, text: body.text }),
            });
          }
          if (req.method === 'POST' && path === '/tasks/tick') {
            return respond(200, { status: 'ok', tick: await taskCenter.tick(), lastTick: taskCenter.lastTick() });
          }
          return respond(404, { error: 'not-found' });
        } catch (error) {
          if (error instanceof TaskCenterError) {
            return respond(400, { error: error.code, message: error.message, ...error.details });
          }
          ctx.logger?.warn?.('task-center route failed: %s', error?.message ?? error);
          return respond(500, { error: 'host-error' });
        }
      }
      if (steward && req.url?.startsWith('/steward/')) {
        const actor = wireIdentity(req.headers);
        const identity = (await loadAccess()).identify(actor);
        if (!identity?.owner) return respond(403, { error: 'forbidden' });
        const owner = identity.principal;
        const path = new URL(req.url, 'http://127.0.0.1').pathname;
        try {
          if (req.method === 'GET' && path === '/steward/status') {
            const snapshot = await steward.snapshot(owner);
            return respond(200, { status: 'ok', ...snapshot, brief: await steward.brief(owner) });
          }
          if (req.method === 'GET' && path === '/steward/orders') {
            return respond(200, { status: 'ok', orders: steward.list(owner), decisions: steward.decisions(owner) });
          }
          if (req.method === 'POST' && path === '/steward/orders') {
            const body = await readJsonBody(req);
            if (!body) return respond(400, { error: 'invalid-body' });
            return respond(200, { status: 'ok', order: await steward.create(owner, body) });
          }
          const control = /^\/steward\/orders\/([a-z0-9]{8})\/(pause|resume|cancel)$/u.exec(path);
          if (req.method === 'POST' && control) {
            return respond(200, { status: 'ok', order: steward.control(owner, control[1], control[2]) });
          }
          if (req.method === 'GET' && path === '/steward/runs') {
            const limit = Number(new URL(req.url, 'http://127.0.0.1').searchParams.get('limit')) || 10;
            return respond(200, { status: 'ok', runs: steward.runs(owner, limit) });
          }
          if (req.method === 'GET' && path === '/steward/notifications') {
            return respond(200, { status: 'ok', notices: steward.notifications(owner) });
          }
          if (req.method === 'POST' && path === '/steward/ack') {
            const body = await readJsonBody(req);
            if (!body?.id) return respond(400, { error: 'invalid-body' });
            return respond(200, steward.ack(owner, body.id));
          }
          if (req.method === 'POST' && path === '/steward/decide') {
            const body = await readJsonBody(req);
            if (!body?.id || typeof body.answer !== 'string') return respond(400, { error: 'invalid-body' });
            return respond(200, { status: 'ok', decision: steward.decide(owner, body.id, body.answer) });
          }
          if (req.method === 'GET' && path === '/steward/brief') {
            return respond(200, { status: 'ok', brief: await steward.brief(owner) });
          }
          if (req.method === 'POST' && path === '/steward/tick') {
            return respond(200, { status: 'ok', tick: await steward.tick(), lastTick: steward.lastTick() });
          }
          return respond(404, { error: 'not-found' });
        } catch (error) {
          if (error instanceof StewardError) return respond(400, { error: error.code, message: error.message, ...error.details });
          ctx.logger?.warn?.('steward route failed: %s', error?.message ?? error);
          return respond(500, { error: 'host-error' });
        }
      }
      if (personal && req.method === 'GET' && req.url?.startsWith('/owner/group-identity')) {
        const actor = wireIdentity(req.headers);
        const prefix = '/owner/group-identity/';
        const now = Date.now();
        for (const [code, claim] of groupIdentities) if (claim.expires <= now) groupIdentities.delete(code);
        if (req.url === '/owner/group-identity' && actor.scope === 'group'
          && qqIdPattern.test(actor.group ?? '') && qqIdPattern.test(actor.sender ?? '')) {
          const previous = [...groupIdentities].find(([, claim]) => claim.sender === actor.sender && claim.group === actor.group);
          if (previous) return respond(200, { code: previous[0] });
          if (groupIdentities.size >= 128) return respond(429, { error: 'busy' });
          const code = randomBytes(6).toString('hex').toUpperCase();
          groupIdentities.set(code, { sender: actor.sender, group: actor.group, expires: now + 10 * 60_000 });
          return respond(200, { code });
        }
        if (req.url.startsWith(prefix) && actor.scope === 'c2c' && (await loadAccess()).identify(actor)?.owner) {
          const code = req.url.slice(prefix.length);
          const claim = identityCodePattern.test(code) && groupIdentities.get(code);
          if (claim) return respond(200, { sender: claim.sender, group: claim.group });
          return respond(404, { error: 'unknown-code' });
        }
        return respond(403, { error: 'forbidden' });
      }
      if (req.url === '/owner/link' && req.method === 'POST' && personal) {
        let bytes = 0;
        const chunks = [];
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 1024) return respond(400, { status: 'invalid' });
          chunks.push(chunk);
        }
        const { code } = JSON.parse(Buffer.concat(chunks));
        return respond(200, personal.link(wireIdentity(req.headers), code));
      }
      if (req.url?.startsWith('/owner/')) {
        const { code, body } = await ownerSessions.route(req, req.url);
        return respond(code, body);
      }
      // 跟任务对话：/jobs/latest 找最近一条；/jobs/:id/say 追加一句话；
      // /jobs/:id/latest 读任务最近一次回复。
      if (req.url === '/jobs/latest' && req.method === 'GET') {
        const access = await loadAccess();
        const identity = access.identify(wireIdentity(req.headers));
        if (!identity?.owner) return respond(403, { error: 'forbidden' });
        const own = [...jobs.values()]
          .filter(job => job.principal === identity.principal)
          .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));
        return respond(200, { status: 'ok', job: own[0] ? publicJob(own[0]) : null });
      }
      const jobChat = /^\/jobs\/([a-f0-9]{24})\/(say|latest)$/u.exec(req.url ?? '');
      if (jobChat) {
        const access = await loadAccess();
        const identity = access.identify(wireIdentity(req.headers));
        if (!identity?.owner) return respond(403, { error: 'forbidden' });
        const job = jobs.get(jobChat[1]);
        if (!job || job.principal !== identity.principal) return respond(404, { error: 'not-found' });
        if (jobChat[2] === 'latest') {
          const view = await latestJobView(sessions, job, AbortSignal.timeout(4000));
          return respond(200, { status: 'ok', ...view });
        }
        if (req.method !== 'POST') return respond(405, { error: 'method' });
        if (!job.sessionId) return respond(409, { error: 'not-started' });
        const body = await readJsonBody(req, 8_192);
        const text = typeof body?.text === 'string' ? body.text.trim() : '';
        if (!text || text.length > 3000) return respond(400, { error: 'invalid-text' });
        // 用最近一页事件的 cursor 作为「说话前」的边界，而不是 state.cursor：
        // state.cursor 是会话状态游标，和事件 seq 不是同一个计数，拿它比较会误把旧回复当新回复。
        const beforePage = await sessions.events({
          address: { kind: 'session', sessionId: job.sessionId }, maxMessages: 1,
        }, AbortSignal.timeout(4000)).catch(() => undefined);
        const beforeSeq = beforePage?.cursor
          ?? (await sessions.state({ sessionId: job.sessionId }, AbortSignal.timeout(4000)).catch(() => ({}))).cursor
          ?? 0;
        await sessions.prompt({
          requestId: `qqbot-say-${randomBytes(6).toString('hex')}`,
          sessionId: job.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, AbortSignal.timeout(4000));
        return respond(202, { status: 'ok', accepted: true, beforeSeq });
      }
      const [, resource, id] = (req.url ?? '').split('/');
      if (resource !== 'jobs' || !jobIdPattern.test(id ?? '') || req.url !== `/jobs/${id}`) {
        return respond(404, { error: 'not-found' });
      }
      const access = await loadAccess();
      const actor = wireIdentity(req.headers);
      const identity = access.identify(actor);
      if (!identity) return respond(403, { error: 'forbidden' });
      const existing = jobs.get(id);
      const jobGroup = !identity.owner && actor.scope === 'group' ? actor.group : undefined;
      const owns = job => job.principal === identity.principal && (!jobGroup || job.group === jobGroup);
      if (existing && !owns(existing)) return respond(404, { error: 'not-found' });
      if (req.method === 'GET') return existing ? respond(200, publicJob(existing)) : respond(404, { error: 'not-found' });
      if (req.method === 'DELETE') {
        if (!existing) return respond(404, { error: 'not-found' });
        if (!existing.canCancel || existing.status !== 'running') return respond(409, { error: 'cannot-cancel' });
        sessions.cancel({ sessionId: existing.sessionId });
        existing.status = 'cancelling';
        existing.canCancel = false;
        void saveJobs();
        return respond(200, publicJob(existing));
      }
      if (req.method !== 'PUT') return respond(405, { error: 'method' });
      const task = await readTask(req).catch(() => undefined);
      if (!task) return respond(400, { error: 'invalid-task' });
      const requested = typeof task.workspace === 'string' ? task.workspace.trim() : '';
      let selected = requested ? access.workspace(identity, requested) : undefined;
      if (!selected && identity.owner) {
        // 没点名工作区时，从任务正文里的路径或项目名推一次；推不出再落主人默认目录。
        // 推断是尽力而为：工作区列表读不到时不能把整条任务挡下来。
        const signal = AbortSignal.timeout(3500);
        const attempt = async operation => {
          try { return await operation(); } catch { return undefined; }
        };
        const target = requested
          ? await attempt(() => findWorkspace(workspaces, llm, requested, signal, defaultModel))
          : (await attempt(() => findWorkspaceByText(workspaces, task.text, signal)))
            ?? (await attempt(() => findWorkspace(workspaces, llm, workspaceHintFromText(task.text), signal, defaultModel)));
        if (target) selected = { ...identity, workspace: target.title, workspacePath: target.path };
      }
      if (!selected) {
        if (!requested) selected = identity;
        else return respond(identity.owner ? 400 : 403, { error: identity.owner ? 'workspace-unresolved' : 'forbidden' });
      }
      const cutoff = Date.now() - 60 * 60_000;
      for (const [key, job] of jobs) if (job.settledAt < cutoff) jobs.delete(key);
      const latest = jobs.get(id);
      if (latest) return owns(latest) ? respond(200, publicJob(latest)) : respond(404, { error: 'not-found' });
      if ([...jobs.values()].some(job => active(job) && job.workspace === selected.principal) || jobs.size >= 128) {
        return respond(409, { error: 'busy' });
      }
      const job = {
        id, principal: identity.principal, workspace: selected.principal,
        workspaceTitle: selected.workspace, group: jobGroup, status: 'queued', createdAt: Date.now(),
      };
      jobs.set(id, job);
      void saveJobs();
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(config.jobTimeoutMs ?? defaultJobTimeoutMs)]);
      void (async () => {
        let directory = selected.workspacePath ?? workspace;
        // 主人（私聊或已绑定的群身份）使用主人默认预设，才能操作目标仓库；
        // 成员仍强制使用 qqbot-member 隔离预设。
        let preset = selected.owner ? config.agentPreset : memberPreset;
        if (!selected.owner) {
          directory = memberWorkspacePath(membersRoot, selected.principal);
          await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
          const entry = await lstat(directory);
          if (!entry.isDirectory() || entry.uid !== process.getuid() || (entry.mode & 0o077)) {
            throw new Error('Invalid isolated workspace');
          }
          preset = memberPreset;
        }
        // 主人没点名工作区时，所有委派共用同一个「委派任务区」，只注册一个 DSH 工作区；
        // 点名了工作区就还是跑在仓库根目录，成员仍各自隔离。
        const sharedRoot = selected.owner && !selected.workspacePath
          ? (typeof config.delegationWorkspace === 'string' && config.delegationWorkspace.trim()
            ? config.delegationWorkspace.trim()
            : delegationArea(bridgeDir))
          : undefined;
        if (sharedRoot) await mkdir(sharedRoot, { recursive: true, mode: 0o700 });
        const lanes = taskDirectories(sharedRoot ?? directory, id);
        await mkdir(lanes.base, { recursive: true, mode: 0o700 });
        const lane = ownerLaneWorkspace(selected, directory, lanes, sharedRoot);
        const dshWorkspace = lane.dsh;
        const dshRelative = relative(dshWorkspace, lanes.dsh);
        const codexInputs = task.backend === 'dsh' ? [] : await stageAttachments(task.attachments, lanes.codex, attachmentRoot);
        const dshInputs = task.backend === 'codex' ? [] : await stageAttachments(task.attachments, lane.attachments, attachmentRoot);
        const dshInputRefs = lane.root || lane.shared ? dshInputs.map(ref => `${dshRelative}/${ref}`) : dshInputs;
        const inputPrompt = (label, refs) => refs.length
          ? [`【${label}】`, '用户随消息提供的图片已复制到当前任务工作区。请直接使用这些相对路径，不要猜测或重新下载。', ...refs.map(ref => `- ${ref}`)].join('\n')
          : '';
        const codexText = [
          task.text,
          inputPrompt('输入素材', codexInputs),
          '',
          '【Codex 独立车道】',
          '这一份完全由 Codex 执行：设计、审美、素材、排版、文件写入和验收都由你负责。',
          '不要等待 DSH，也不要把制作交给 DSH。所有成品写入当前目录。',
          'Python、Blender 或本地工具只能由你主动调用，不能替代你完成设计和成品。',
        ].join('\n');
        const dshText = [
          task.text,
          inputPrompt('输入素材', dshInputRefs),
          '',
          '【DSH 独立车道】',
          '这一份完全由你当前的默认模型执行：设计、审美、素材、排版、文件写入和验收都由你负责。',
          '不要调用 Codex，也不要把制作交给 Codex。',
          lane.root
            ? `当前工作区是「${selected.workspace}」的根目录，直接在这里操作，不要切换到 task-* 子目录。测试和命令都在仓库根目录执行；报告直接回复正文，如需回传文件请写入 ${dshRelative}/。`
            : lane.shared
              ? `没有点名工作区的委派都落在同一个「${delegationAreaName}」里，这条任务的目录是 ${dshRelative}/；所有成品写进这个目录，不要写到任务区根目录，也不要写进别的 task-* 目录。`
              : selected.owner ? '所有成品写入当前工作区。' : `所有成品写入当前工作区的 ${dshRelative}/ 目录。`,
        ].join('\n');
        const runDshLane = async targetJob => {
          await mkdir(lanes.dsh, { recursive: true, mode: 0o700 });
          const { workspace: { workspaceId }, created } = await workspaces.create({ path: dshWorkspace });
          if (created && !lane.root) await workspaces.rename({
            workspaceId,
            title: selected.owner
              ? (lane.shared ? `小易 · ${delegationAreaName}` : `小易 · ${id.slice(0, 8)}`)
              : `小易 · ${selected.workspace}`,
          });
          signal.throwIfAborted();
          await runJob(targetJob, sessions, workspaceId, dshText, signal, preset, { model: task.dshModel, ctx });
          targetJob.files = await collectDeliverables([lanes.dsh]);
          targetJob.result = appendDeliverables(targetJob.result, targetJob.files);
        };

        if (task.backend === 'codex') {
          await mkdir(lanes.codex, { recursive: true, mode: 0o700 });
          await runCodex(job, lanes.codex, codexText, signal, task.model, codexRunner);
          job.files = await collectDeliverables([lanes.codex]);
          job.result = appendDeliverables(job.result, job.files);
          return;
        }
        if (task.backend === 'dsh') {
          await runDshLane(job);
          return;
        }

        job.status = 'running';
        job.progress = { stage: 'drawing', label: 'DSH 和 Codex 正在同时制作' };
        await mkdir(lanes.codex, { recursive: true, mode: 0o700 });
        const codexJob = { id, status: 'queued' };
        const dshJob = { id, status: 'queued' };
        const codexPromise = runCodex(codexJob, lanes.codex, codexText, signal, task.model, codexRunner)
          .then(async () => {
            codexJob.files = await collectDeliverables([lanes.codex]);
            codexJob.result = appendDeliverables(codexJob.result, codexJob.files);
          })
          .catch(error => {
            codexJob.status = signal.aborted ? 'timed-out' : 'failed';
            codexJob.error = error.message;
          });
        const dshPromise = runDshLane(dshJob).catch(error => {
          dshJob.status = signal.aborted ? 'timed-out' : 'failed';
          dshJob.error = error.message;
        });
        await Promise.all([codexPromise, dshPromise]);
        job.sessionId = dshJob.sessionId;
        job.result = combineLaneResults(codexJob, dshJob);
        job.files = [...new Set([...(codexJob.files ?? []), ...(dshJob.files ?? [])])];
        job.progress = { stage: 'done', label: '两份都已完成' };
        const done = [codexJob, dshJob].filter(item => item.status === 'done').length;
        job.status = signal.aborted ? 'timed-out' : done === 2 ? 'done' : done === 1 ? 'partial' : 'failed';
      })().catch(error => {
        job.canCancel = false;
        job.status = signal.aborted ? 'timed-out' : 'failed';
        job.error = error.message;
        if (!signal.aborted) ctx.logger?.warn?.('owner DSH job failed (%s)', id);
      }).finally(() => { job.settledAt = Date.now(); void saveJobs(); });
      return respond(202, publicJob(job));
    } catch {
      if (!res.headersSent) respond(500, { error: 'host-error' });
    }
  });
  const dispose = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    server.close();
    ownerSessions.close();
    steward?.close();
    taskCenter?.close();
    if (typeof offApproval === 'function') offApproval();
    if (typeof offQuestion === 'function') offQuestion();
    personal?.close();
  };
  ctx.on('dispose', dispose);
  ctx.effect(() => dispose);
  server.listen(socket);
  await once(server, 'listening');
}
