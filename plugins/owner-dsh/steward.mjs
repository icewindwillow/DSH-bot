/**
 * 小易的 DSH 总管（steward）。
 *
 * 这是「常驻监管」的核心：主人用一句话把某个工作区交给她盯着，
 * 她每隔一会儿看一次；工作区里没有正在跑的工作、也安静了足够久，
 * 就自动新建一条 DSH 会话，执行下一轮任务。每轮结束都会汇报，
 * 连续失败或需要主人拍板时进入决策队列。
 *
 * 设计约束：
 * - 只在这里做确定性的调度，不让模型决定「要不要开工」；
 * - 所有状态落 SQLite，桌面进程重启后还能接上；
 * - 同一时间最多只跑一轮，避免把机器和额度打满；
 * - 每轮都是全新会话，不把上一轮上下文带进来，结果只归档不续聊；
 * - 不主动创建新的总管订单，防止自我繁殖。
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const idPattern = /^[a-z0-9]{8}$/u;
const maxTask = 4000;
const maxOrdersPerOwner = 4;
const maxRounds = 20;
const minIdleMinutes = 3;
const maxIdleMinutes = 240;
const minCooldownMinutes = 5;
const maxCooldownMinutes = 240;
const defaultConfig = {
  tickMs: 60_000,
  maxConcurrentRuns: 1,
  maxRounds,
  maxOrdersPerOwner,
  minIdleMinutes,
  maxIdleMinutes,
  minCooldownMinutes,
  maxCooldownMinutes,
  autoApproveTools: ['read', 'glob', 'grep', 'write', 'edit'],
  dailyLimit: 8,
  failureLimit: 3,
  resultLimit: 1600,
};

const clamp = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};

const textOf = (value, limit = 400) => {
  const text = String(value ?? '').replace(/\r\n?/gu, '\n').trim();
  return [...text].slice(0, limit).join('');
};
const oneLine = (value, limit = 160) => textOf(value, limit).replace(/\s+/gu, ' ');
const nowIso = ms => new Date(ms).toISOString();

function dayStart(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function resultText(value, limit) {
  const text = textOf(value, limit * 2);
  const chars = [...text];
  return chars.length > limit ? `${chars.slice(0, limit).join('')}\n…` : text;
}

export class StewardError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StewardError';
    this.code = code;
    this.details = details;
  }
}

/**
 * 只做纯函数的工作区匹配：先精确匹配标题、路径、目录名，再按词重合度匹配。
 * 返回 { workspace } 或 { error: 'missing'|'ambiguous', names }。
 */
export function matchWorkspace(items, requested) {
  const wanted = String(requested ?? '').normalize('NFKC').trim().toLocaleLowerCase();
  if (!wanted) return { error: 'missing', names: [] };
  const rows = Array.isArray(items) ? items : [];
  const exact = rows.filter(item => [item.title, item.path, basename(item.path ?? '')]
    .some(value => typeof value === 'string' && value.normalize('NFKC').trim().toLocaleLowerCase() === wanted));
  if (exact.length === 1) return { workspace: exact[0] };
  if (exact.length > 1) return { error: 'ambiguous', names: exact.map(item => item.title) };
  const words = wanted.split(/[^\p{L}\p{N}_-]+/u).filter(word => word.length > 1);
  const scored = rows.map(item => {
    const haystack = [item.title, item.path, basename(item.path ?? '')]
      .filter(Boolean).join(' ').normalize('NFKC').toLocaleLowerCase();
    return { item, score: words.filter(word => haystack.includes(word)).length };
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score);
  if (scored.length > 0 && scored[0].score > (scored[1]?.score ?? 0)) return { workspace: scored[0].item };
  if (scored.length > 0) {
    const top = scored.filter(row => row.score === scored[0].score).slice(0, 6);
    if (top.length > 1) return { error: 'ambiguous', names: top.map(row => row.item.title) };
    return { workspace: top[0].item };
  }
  return { error: 'missing', names: [] };
}

export function buildRoundPrompt(order, run, extra = '') {
  const workspace = order.workspace;
  const round = run.round;
  const total = order.rounds_total;
  const remaining = Math.max(0, total - round + 1);
  return [
    `【小易总管 · 常驻任务第 ${round}/${total} 轮】`,
    `主人把工作区「${workspace}」交给你常驻盯着。本轮由总管自动排程，已经确认工作区当前空闲。`,
    '',
    '本轮要求：',
    `- 只执行这 1 轮；不要一次把剩余 ${Math.max(0, remaining - 1)} 轮全做完，也不要新建或修改常驻指令。`,
    ...(total > 1 ? [`- 任务里的「${total} 场/次」已经拆成 ${total} 轮：本轮只做其中 1 场（总第 ${round} 场），不要一次跑完所有场次。`] : []),
    `- 任务内容：${order.task}`,
    `- 工作目录：${order.workspace_path}`,
    '- 直接在当前工作目录操作；不要切换到别的仓库，也不要删除与任务无关的文件。',
    '- 完成后用一段话汇报：实际做了什么、结果如何、关键证据（命令、日志、文件路径），以及是否需要主人拍板。',
    '- 如果失败或环境不满足，保留原始报错，说明卡点；不要假装成功，也不要为了通过而放宽测试。',
    extra,
  ].filter(Boolean).join('\n');
}

function normalizeOrderInput(input) {
  const workspace = textOf(input?.workspace, 180);
  const task = textOf(input?.task, maxTask);
  if (!workspace) throw new StewardError('bad-workspace', '要告诉我盯哪个工作区。');
  if (!task) throw new StewardError('bad-task', '要在空闲时做什么？');
  return {
    workspace,
    task,
    rounds: clamp(input?.rounds, 1, maxRounds, 1),
    idleMinutes: clamp(input?.idleMinutes, minIdleMinutes, maxIdleMinutes, 15),
    cooldownMinutes: clamp(input?.cooldownMinutes, minCooldownMinutes, maxCooldownMinutes, 20),
    dailyLimit: clamp(input?.dailyLimit, 1, 48, defaultConfig.dailyLimit),
    autoApprove: input?.autoApprove === true,
    agentPreset: typeof input?.agentPreset === 'string' && input.agentPreset.trim()
      ? input.agentPreset.trim().slice(0, 80) : undefined,
  };
}

export function createSteward({
  dbPath,
  sessionController,
  workspaceController,
  agents,
  notify,
  logger,
  config = {},
  now = () => Date.now(),
} = {}) {
  if (!dbPath) throw new Error('steward dbPath is required');
  if (!sessionController) throw new Error('steward sessionController is required');
  if (!workspaceController) throw new Error('steward workspaceController is required');
  const options = { ...defaultConfig, ...config };
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  chmodSync(dbPath, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      workspace TEXT NOT NULL,
      workspace_id TEXT,
      workspace_path TEXT NOT NULL,
      task TEXT NOT NULL,
      rounds_total INTEGER NOT NULL,
      rounds_done INTEGER NOT NULL DEFAULT 0,
      idle_minutes INTEGER NOT NULL,
      cooldown_minutes INTEGER NOT NULL,
      daily_limit INTEGER NOT NULL,
      auto_approve INTEGER NOT NULL DEFAULT 0,
      agent_preset TEXT,
      status TEXT NOT NULL,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      last_run_at INTEGER,
      next_eligible_at INTEGER,
      failures INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      round INTEGER NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL,
      started INTEGER NOT NULL,
      ended INTEGER,
      result TEXT,
      error TEXT,
      notified INTEGER NOT NULL DEFAULT 0,
      workspace TEXT,
      title TEXT
    );
    CREATE TABLE IF NOT EXISTS notices (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      priority TEXT NOT NULL,
      created INTEGER NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0,
      order_id TEXT,
      run_id TEXT
    );
    CREATE TABLE IF NOT EXISTS decisions (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      order_id TEXT,
      run_id TEXT,
      kind TEXT NOT NULL,
      question TEXT NOT NULL,
      options TEXT NOT NULL,
      status TEXT NOT NULL,
      answer TEXT,
      created INTEGER NOT NULL,
      resolved INTEGER
    );
    CREATE INDEX IF NOT EXISTS orders_owner ON orders(owner, status);
    CREATE INDEX IF NOT EXISTS runs_order ON runs(order_id, started);
    CREATE INDEX IF NOT EXISTS notices_owner ON notices(owner, delivered, created);
    CREATE INDEX IF NOT EXISTS decisions_owner ON decisions(owner, status, created);
  `);

  // 桌面进程重启或热更新后，上一进程留下的 running/queued 行不会再有人收尾。
  // 先把它们标成中断，并给订单一个冷却窗口，避免刚启动就误判为空闲、重复开一轮。
  const interrupted = db.prepare("SELECT id,order_id FROM runs WHERE status IN ('queued','running')").all();
  if (interrupted.length > 0) {
    const ended = now();
    db.prepare("UPDATE runs SET status='failed', ended=?, error=? WHERE status IN ('queued','running')")
      .run(ended, '桌面进程重启，上一轮中断');
    for (const run of interrupted) {
      const order = db.prepare('SELECT * FROM orders WHERE id=?').get(run.order_id);
      if (!order || order.status !== 'active') continue;
      db.prepare('UPDATE orders SET failures=?, last_error=?, next_eligible_at=?, updated=? WHERE id=?')
        .run(Number(order.failures) + 1, '桌面进程重启，上一轮中断',
          ended + Number(order.cooldown_minutes) * 60_000, ended, order.id);
    }
  }

  const activeRuns = new Map(); // runId -> { run, order, sessionId, controller, requestId }
  const seenApprovals = new Set();
  const lifetime = new AbortController();
  let timer;
  let ticking;
  let tickingSince = 0;
  let closed = false;
  let lastTick = { at: null, started: 0, error: null };
  const logPath = join(dirname(dbPath), 'steward.log');
  const trace = message => {
    try {
      appendFileSync(logPath, `${new Date(now()).toISOString()} ${message}\n`, { mode: 0o600 });
    } catch { /* 日志写不进去不能影响调度 */ }
  };
  const guard = async (label, promise, timeoutMs) => {
    const startedAt = now();
    let timerId;
    try {
      const value = await Promise.race([
        promise,
        new Promise((_, reject) => {
          timerId = setTimeout(() => reject(new Error(`${label} 超时 ${timeoutMs}ms`)), timeoutMs);
          timerId.unref?.();
        }),
      ]);
      trace(`${label} ok ${now() - startedAt}ms`);
      return value;
    } catch (error) {
      trace(`${label} fail ${now() - startedAt}ms: ${oneLine(error?.message ?? error, 240)}`);
      throw error;
    } finally {
      clearTimeout(timerId);
    }
  };

  const query = {
    orderById: db.prepare('SELECT * FROM orders WHERE id=?'),
    ordersByOwner: db.prepare('SELECT * FROM orders WHERE owner=? ORDER BY created DESC'),
    activeOrders: db.prepare("SELECT * FROM orders WHERE status='active' ORDER BY created"),
    runById: db.prepare('SELECT * FROM runs WHERE id=?'),
    runsByOrder: db.prepare('SELECT * FROM runs WHERE order_id=? ORDER BY started DESC'),
    recentRuns: db.prepare('SELECT * FROM runs WHERE owner=? ORDER BY started DESC LIMIT ?'),
    pendingDecisions: db.prepare("SELECT * FROM decisions WHERE owner=? AND status='pending' ORDER BY created"),
    decisionById: db.prepare('SELECT * FROM decisions WHERE id=?'),
    notices: db.prepare('SELECT * FROM notices WHERE owner=? AND delivered=0 ORDER BY created LIMIT 20'),
  };

  function emitNotice({ owner, kind, title, text, priority = 'normal', orderId, runId }) {
    const notice = {
      id: randomUUID().replaceAll('-', '').slice(0, 12),
      owner, kind, title: oneLine(title, 80), text: textOf(text, 1200),
      priority, created: now(), orderId: orderId ?? null, runId: runId ?? null,
    };
    db.prepare('INSERT INTO notices(id,owner,kind,title,text,priority,created,order_id,run_id) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(notice.id, notice.owner, notice.kind, notice.title, notice.text, notice.priority, notice.created, notice.orderId, notice.runId);
    try {
      void Promise.resolve(notify?.({
        source: 'steward',
        title: notice.title,
        text: notice.text,
        priority: notice.priority,
        duration: notice.priority === 'high' ? 12000 : 9000,
      })).catch(error => logger?.debug?.('steward notify failed: %s', error?.message ?? error));
    } catch (error) {
      logger?.debug?.('steward notify threw: %s', error?.message ?? error);
    }
    return notice;
  }

  async function baseline(signal) {
    const stream = workspaceController.follow(signal ?? AbortSignal.timeout(4000))[Symbol.asyncIterator]();
    try {
      const first = await stream.next();
      if (first.value?.type !== 'baseline') throw new StewardError('workspace-unavailable', '读取工作区列表失败');
      return first.value.value;
    } finally {
      await stream.return?.();
    }
  }

  async function resolveWorkspace(order) {
    const snapshot = await baseline();
    const rows = Array.isArray(snapshot.items) ? snapshot.items : [];
    const byId = order.workspace_id ? rows.find(item => item.workspaceId === order.workspace_id) : undefined;
    if (byId) return byId;
    const matched = matchWorkspace(rows, order.workspace);
    if (matched.workspace) return matched.workspace;
    throw new StewardError('workspace-missing', `找不到工作区「${order.workspace}」。`, { names: matched.names ?? [] });
  }

  function sessionIdsOf(workspace) {
    return new Set(Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []);
  }

  async function activityOf(order) {
    const workspace = await resolveWorkspace(order);
    const { items } = await sessionController.list({}, AbortSignal.timeout(4000));
    const ids = sessionIdsOf(workspace);
    const own = new Set([...activeRuns.values()].map(entry => entry.sessionId).filter(Boolean));
    const related = (Array.isArray(items) ? items : []).filter(item =>
      ids.has(item.sessionId) || item.cwd === workspace.path);
    const running = related.filter(item => item.running && !own.has(item.sessionId));
    const lastActive = related.reduce((latest, item) => Math.max(latest, Number(item.updatedAt) || 0), 0);
    return {
      workspace,
      running,
      lastActive,
      runningCount: running.length,
      idleMs: lastActive > 0 ? Math.max(0, now() - lastActive) : Number.POSITIVE_INFINITY,
    };
  }

  function dailyRuns(order) {
    const row = db.prepare("SELECT count(*) AS count FROM runs WHERE order_id=? AND started>=?")
      .get(order.id, dayStart(now()));
    return Number(row?.count ?? 0);
  }

  function updateOrder(id, patch) {
    const fields = Object.keys(patch);
    if (fields.length === 0) return;
    db.prepare(`UPDATE orders SET ${fields.map(field => `${field}=?`).join(',')}, updated=? WHERE id=?`)
      .run(...fields.map(field => patch[field]), now(), id);
  }

  function orderView(row) {
    if (!row) return undefined;
    return {
      id: row.id,
      workspace: row.workspace,
      path: row.workspace_path,
      task: row.task,
      roundsTotal: row.rounds_total,
      roundsDone: row.rounds_done,
      idleMinutes: row.idle_minutes,
      cooldownMinutes: row.cooldown_minutes,
      dailyLimit: row.daily_limit,
      status: row.status,
      created: row.created,
      updated: row.updated,
      lastRunAt: row.last_run_at,
      nextEligibleAt: row.next_eligible_at,
      failures: row.failures,
      lastError: row.last_error,
      running: [...activeRuns.values()].some(entry => entry.order.id === row.id),
    };
  }

  function runView(row) {
    if (!row) return undefined;
    const active = activeRuns.get(row.id);
    return {
      id: row.id,
      orderId: row.order_id,
      round: row.round,
      sessionId: row.session_id,
      status: active && row.status === 'running' ? 'running' : row.status,
      started: row.started,
      ended: row.ended,
      result: row.result,
      error: row.error,
      workspace: row.workspace,
      title: row.title,
    };
  }

  function createOrder(owner, input) {
    const normalized = normalizeOrderInput(input);
    const existing = query.ordersByOwner.all(owner);
    const live = existing.filter(row => row.status === 'active' || row.status === 'paused');
    if (live.length >= options.maxOrdersPerOwner) {
      throw new StewardError('order-limit', `最多同时保留 ${options.maxOrdersPerOwner} 条常驻指令，先停掉一条吧。`);
    }
    // 工作区解析放在调度时做，创建时只校验格式；如果当下就能解析，顺手记下准确路径。
    const id = randomUUID().replaceAll('-', '').slice(0, 8);
    const created = now();
    db.prepare(`INSERT INTO orders(id,owner,workspace,workspace_id,workspace_path,task,rounds_total,rounds_done,
      idle_minutes,cooldown_minutes,daily_limit,auto_approve,agent_preset,status,created,updated,next_eligible_at)
      VALUES(?,?,?,?,?,?,?,0,?,?,?,?,?,'active',?,?,?)`)
      .run(id, owner, normalized.workspace, null, '', normalized.task, normalized.rounds,
        normalized.idleMinutes, normalized.cooldownMinutes, normalized.dailyLimit,
        normalized.autoApprove ? 1 : 0, normalized.agentPreset ?? null, created, created, created);
    return query.orderById.get(id);
  }

  async function create(owner, input) {
    const row = createOrder(owner, input);
    // 创建时就把工作区钉死，避免接了一条永远开不了工的指令。
    try {
      const workspace = await resolveWorkspace(row);
      updateOrder(row.id, { workspace_id: workspace.workspaceId, workspace_path: workspace.path, workspace: workspace.title });
    } catch (error) {
      db.prepare('DELETE FROM orders WHERE id=?').run(row.id);
      if (error instanceof StewardError) throw error;
      throw error;
    }
    const latest = query.orderById.get(row.id);
    emitNotice({
      owner, kind: 'order-created', title: '总管已接单',
      text: `我会盯着「${latest.workspace}」：没有工作在跑、安静 ${latest.idle_minutes} 分钟后，开始「${oneLine(latest.task, 80)}」，共 ${latest.rounds_total} 轮。`,
      orderId: latest.id,
    });
    return orderView(latest);
  }

  function list(owner) {
    return query.ordersByOwner.all(owner).map(orderView);
  }

  function runs(owner, limit = 10) {
    return query.recentRuns.all(owner, clamp(limit, 1, 50, 10)).map(runView);
  }

  function control(owner, id, action) {
    const row = idPattern.test(id ?? '') ? query.orderById.get(id) : undefined;
    if (!row || row.owner !== owner) throw new StewardError('not-found', '找不到这条常驻指令。');
    if (action === 'pause') {
      if (row.status !== 'active') throw new StewardError('not-active', '这条常驻指令现在不在运行。');
      updateOrder(row.id, { status: 'paused' });
      emitNotice({ owner, kind: 'order-paused', title: '总管已暂停', text: `「${row.workspace}」的常驻任务先停在这里。`, orderId: row.id });
    } else if (action === 'resume') {
      if (row.status !== 'paused' && row.status !== 'active') throw new StewardError('not-paused', '这条常驻指令已经结束了。');
      updateOrder(row.id, { status: 'active', next_eligible_at: now(), failures: 0 });
      emitNotice({ owner, kind: 'order-resumed', title: '总管继续', text: `「${row.workspace}」的常驻任务继续盯着。`, orderId: row.id });
    } else if (action === 'cancel') {
      updateOrder(row.id, { status: 'cancelled' });
      emitNotice({ owner, kind: 'order-cancelled', title: '总管已停止', text: `「${row.workspace}」的常驻任务已取消。`, orderId: row.id });
    } else {
      throw new StewardError('bad-action', '只支持暂停、继续或取消。');
    }
    return orderView(query.orderById.get(row.id));
  }

  function listDecisions(owner) {
    return query.pendingDecisions.all(owner).map(row => ({
      id: row.id, orderId: row.order_id, runId: row.run_id, kind: row.kind,
      question: row.question, options: JSON.parse(row.options), created: row.created,
    }));
  }

  function createDecision({ owner, kind, question, options, orderId, runId }) {
    const id = randomUUID().replaceAll('-', '').slice(0, 8);
    db.prepare('INSERT INTO decisions(id,owner,order_id,run_id,kind,question,options,status,created) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, owner, orderId ?? null, runId ?? null, kind, textOf(question, 600), JSON.stringify(options ?? []), 'pending', now());
    emitNotice({
      owner, kind: 'decision', title: '等你拍板', priority: 'high',
      text: `${textOf(question, 300)}\n回复「总管 ${options?.map(item => item.value).join(' / ') ?? '继续 / 暂停'}」即可。`,
      orderId, runId,
    });
    return id;
  }

  function decide(owner, id, answer) {
    const row = query.decisionById.get(id ?? '');
    if (!row || row.owner !== owner || row.status !== 'pending') {
      throw new StewardError('not-found', '这条待办已经处理过或不存在。');
    }
    const options = JSON.parse(row.options);
    const wanted = String(answer ?? '').trim();
    const option = options.find(item => item.value === wanted)
      ?? options.find(item => item.label && wanted.includes(item.value));
    if (!option) throw new StewardError('bad-answer', `可以回复：${options.map(item => item.value).join(' / ')}。`);
    db.prepare('UPDATE decisions SET status=?,answer=?,resolved=? WHERE id=?').run('resolved', option.value, now(), row.id);
    if (row.order_id) {
      if (option.value === 'retry') updateOrder(row.order_id, { failures: 0, status: 'active', next_eligible_at: now() });
      else if (option.value === 'pause') updateOrder(row.order_id, { status: 'paused' });
      else if (option.value === 'cancel') updateOrder(row.order_id, { status: 'cancelled' });
    }
    emitNotice({ owner, kind: 'decision-resolved', title: '收到你的决定', text: `总管按「${option.value}」处理了。`, orderId: row.order_id, runId: row.run_id });
    return { id: row.id, answer: option.value };
  }

  function settle(run, order, status, { result, error, reason } = {}) {
    const ended = now();
    const clean = {
      done: 'done',
      failed: 'failed',
      cancelled: 'cancelled',
      blocked: 'blocked',
      'no-result': 'done',
    }[status] ?? 'failed';
    db.prepare('UPDATE runs SET status=?,ended=?,result=?,error=? WHERE id=?')
      .run(clean, ended, result ? resultText(result, options.resultLimit) : null, error ?? null, run.id);
    const roundsDone = clean === 'done' ? order.rounds_done + 1 : order.rounds_done;
    const patch = {
      last_run_at: ended,
      next_eligible_at: ended + order.cooldown_minutes * 60_000,
      rounds_done: roundsDone,
    };
    if (clean === 'done') {
      patch.failures = 0;
      patch.last_error = null;
    } else if (clean === 'failed') {
      patch.failures = order.failures + 1;
      patch.last_error = oneLine(error ?? reason ?? '本轮没有完成', 300);
    } else if (clean === 'blocked') {
      patch.last_error = oneLine(reason ?? '需要主人查看', 300);
    }
    if (clean === 'done' && roundsDone >= order.rounds_total) {
      patch.status = 'done';
    } else if (clean === 'failed' && patch.failures >= options.failureLimit) {
      patch.status = 'paused';
    }
    updateOrder(order.id, patch);
    const latest = query.orderById.get(order.id);
    const title = `${latest.workspace} · 第 ${run.round}/${latest.rounds_total} 轮`;
    if (clean === 'done') {
      emitNotice({
        owner: order.owner, kind: 'run-done', title: `${title}完成`,
        text: result ? resultText(result, 900) : '这一轮结束了，但没有回传正文。可以到 DSH 工作区查看。',
        orderId: order.id, runId: run.id,
      });
      if (latest.status === 'done') {
        emitNotice({
          owner: order.owner, kind: 'order-done', title: '常驻任务全部完成',
          text: `「${latest.workspace}」的 ${latest.rounds_total} 轮都跑完了。需要的话我再接一条。`,
          orderId: order.id,
        });
      }
    } else {
      emitNotice({
        owner: order.owner, kind: 'run-failed', title: `${title}没跑完`, priority: 'high',
        text: `${oneLine(error ?? reason ?? '本轮没有完成', 500)}${result ? `\n\n最后输出：\n${resultText(result, 500)}` : ''}`,
        orderId: order.id, runId: run.id,
      });
      if (latest.status === 'paused') {
        createDecision({
          owner: order.owner, kind: 'failures', orderId: order.id, runId: run.id,
          question: `「${latest.workspace}」连续 ${latest.failures} 轮没跑完，我先停下了。要重试、继续暂停，还是取消？`,
          options: [{ label: '重试一次', value: 'retry' }, { label: '保持暂停', value: 'pause' }, { label: '取消这条', value: 'cancel' }],
        });
      }
    }
    logger?.info?.('[steward] run %s %s (%s)', run.id, clean, oneLine(result ?? error ?? reason, 120));
  }

  async function runLoop(entry, prompt, signal) {
    const { run, order } = entry;
    let iterator;
    try {
      iterator = sessionController.observeEvent({ address: { kind: 'session', sessionId: run.session_id } }, signal)[Symbol.asyncIterator]();
      const ready = await guard('observe-ready', iterator.next(), 10_000);
      if (ready.value?.type !== 'ready') throw new Error('观察会话失败');
      signal.throwIfAborted();
      await guard('prompt', sessionController.prompt({
        requestId: entry.requestId,
        sessionId: run.session_id,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, signal), 15_000);
      let currentTurn;
      let result = '';
      let mixed = false;
      db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
      for await (const frame of { [Symbol.asyncIterator]: () => iterator }) {
        if (frame.type !== 'event') continue;
        const { event } = frame;
        if (event.type === 'turn/start') {
          currentTurn = event.data?.turn;
          result = '';
          mixed = false;
        }
        if (event.type === 'user/message') {
          if (event.data?.source?.rpcId === entry.requestId) entry.started = true;
          else if (entry.started) mixed = true;
          continue;
        }
        if (currentTurn === undefined || event.data?.turn !== currentTurn) continue;
        if (event.type === 'assistant/message' && !event.data.interrupted) {
          const content = Array.isArray(event.data.message?.content) ? event.data.message.content : [];
          const text = content.filter(part => part.type === 'text').map(part => part.text).join('').trim();
          if (text) result = text;
        }
        if (event.type === 'turn/end') {
          const reason = event.data?.reason?.kind ?? 'completed';
          if (reason === 'aborted') settle(run, order, 'cancelled', { result, reason: '这一轮被取消' });
          else if (mixed) {
            // 桌面可能因为打开会话、补发上下文等原因多写了一条 user/message；
            // 只要本轮完成了并拿到正文，就按完成处理，不把一次成功的任务记成失败。
            if (result) settle(run, order, 'done', { result });
            else settle(run, order, 'blocked', { reason: '这轮还收到了桌面输入，需要主人查看' });
          }
          else if (reason === 'completed' || reason === 'max-tokens') settle(run, order, result ? 'done' : 'no-result', { result });
          else settle(run, order, 'failed', { result, error: event.data?.reason?.error?.message ?? `回合以 ${reason} 结束` });
          return;
        }
      }
      settle(run, order, 'failed', { result, error: '会话观察流提前结束' });
    } catch (error) {
      if (signal.aborted) settle(run, order, 'cancelled', { reason: '总管停止' });
      else settle(run, order, 'failed', { error: error?.message ?? String(error) });
    } finally {
      await iterator?.return?.();
      activeRuns.delete(run.id);
    }
  }

  async function launch(order) {
    const activity = await activityOf(order);
    const workspace = activity.workspace;
    const roundsDone = Number(order.rounds_done) || 0;
    const round = roundsDone + 1;
    if (round > order.rounds_total) {
      updateOrder(order.id, { status: 'done' });
      return undefined;
    }
    const created = await guard('session-create', sessionController.create({
      workspaceId: workspace.workspaceId,
      ...(order.agent_preset ? { agentPreset: order.agent_preset } : {}),
    }), 15_000);
    const sessionId = created.sessionId;
    const run = {
      id: randomUUID().replaceAll('-', '').slice(0, 8),
      round,
    };
    const entry = {
      run: { ...run, session_id: sessionId },
      order,
      sessionId,
      requestId: `steward-${run.id}`,
      controller: new AbortController(),
      started: false,
    };
    activeRuns.set(run.id, entry);
    db.prepare(`INSERT INTO runs(id,order_id,owner,round,session_id,status,started,workspace,title)
      VALUES(?,?,?,?,?,'queued',?,?,?)`)
      .run(run.id, order.id, order.owner, round, sessionId, now(), workspace.title,
        `总管 · ${workspace.title} · 第${round}/${order.rounds_total}轮`);
    updateOrder(order.id, {
      workspace_id: workspace.workspaceId,
      workspace_path: workspace.path,
      workspace: workspace.title,
      last_run_at: now(),
    });
    try {
      await guard('session-rename', sessionController.rename({ sessionId, title: `总管 · ${workspace.title} · 第${round}/${order.rounds_total}轮` }), 5_000);
    } catch { /* 标题失败不影响执行 */ }
    const latestOrder = query.orderById.get(order.id);
    const prompt = buildRoundPrompt(latestOrder, { ...run, round }, '');
    void runLoop(entry, prompt, entry.controller.signal);
    emitNotice({
      owner: order.owner, kind: 'run-start', title: `${workspace.title} · 第 ${round}/${order.rounds_total} 轮开工`,
      text: `工作区安静了，我开始第 ${round} 轮：${oneLine(order.task, 100)}`,
      orderId: order.id, runId: run.id,
    });
    return { order: orderView(latestOrder), run: runView(query.runById.get(run.id)) };
  }

  async function tick() {
    if (closed) return { started: [] };
    if (ticking) {
      if (now() - tickingSince > 120_000) {
        trace('tick watchdog: previous tick exceeded 120s, starting a fresh one');
        ticking = undefined;
      } else {
        return ticking;
      }
    }
    tickingSince = now();
    ticking = (async () => {
      const started = [];
      try {
        if (activeRuns.size >= options.maxConcurrentRuns) return { started };
        const rows = query.activeOrders.all();
        for (const row of rows) {
          if (activeRuns.size >= options.maxConcurrentRuns) break;
          if (Number(row.rounds_done) >= Number(row.rounds_total)) {
            updateOrder(row.id, { status: 'done' });
            continue;
          }
          if (row.next_eligible_at && row.next_eligible_at > now()) continue;
          if (dailyRuns(row) >= row.daily_limit) continue;
          let activity;
          try {
            activity = await guard(`activity:${row.id}`, activityOf(row), 12_000);
          } catch (error) {
            if (error?.code === 'workspace-missing') {
              updateOrder(row.id, { status: 'paused', last_error: error.message });
              createDecision({
                owner: row.owner, kind: 'workspace', orderId: row.id,
                question: error.message + ' 要我继续等这个工作区出现，还是取消这条常驻指令？',
                options: [{ label: '继续等', value: 'retry' }, { label: '取消', value: 'cancel' }],
              });
              continue;
            }
            logger?.warn?.('[steward] activity failed: %s', error?.message ?? error);
            continue;
          }
          if (activity.runningCount > 0) continue;
          if (activity.idleMs < Number(row.idle_minutes) * 60_000) continue;
          try {
            const launched = await guard(`launch:${row.id}`, launch(row), 25_000);
            if (launched) started.push(launched);
          } catch (error) {
            updateOrder(row.id, {
              failures: Number(row.failures) + 1,
              last_error: oneLine(error?.message ?? error, 300),
              next_eligible_at: now() + Number(row.cooldown_minutes) * 60_000,
            });
            emitNotice({
              owner: row.owner, kind: 'run-failed', title: '总管这轮没能开工', priority: 'high',
              text: oneLine(error?.message ?? error, 500), orderId: row.id,
            });
          }
        }
      } catch (error) {
        lastTick = { at: now(), started: started.length, error: oneLine(error?.message ?? error, 300) };
        throw error;
      } finally {
        ticking = undefined;
        tickingSince = 0;
      }
      lastTick = { at: now(), started: started.length, error: null };
      return { started };
    })();
    try {
      return await ticking;
    } catch (error) {
      logger?.warn?.('[steward] tick failed: %s', error?.message ?? error);
      return { started: [], error: oneLine(error?.message ?? error, 300) };
    }
  }

  function start() {
    if (closed || timer) return;
    timer = setInterval(() => { void tick(); }, options.tickMs);
    timer.unref?.();
    setTimeout(() => { void tick(); }, 5000).unref?.();
  }

  async function brief(owner) {
    const orders = list(owner);
    const decisions = listDecisions(owner);
    const recent = runs(owner, 5);
    const lines = [];
    const active = orders.filter(order => order.status === 'active' || order.status === 'paused');
    if (active.length === 0) lines.push('现在没有常驻监管。跟我说「看着 SIMDM 工作区，闲下来就跑 5 场实机」就会接一条。');
    else {
      lines.push('我在盯：');
      for (const order of active) {
        const state = order.status === 'paused' ? '暂停' : order.running ? '正在跑' : '盯着';
        lines.push(`· ${order.workspace}｜第 ${order.roundsDone}/${order.roundsTotal} 轮｜${state}${order.lastError ? `｜${oneLine(order.lastError, 80)}` : ''}`);
      }
    }
    if (decisions.length > 0) {
      lines.push('', '等你拍板：');
      for (const decision of decisions.slice(0, 3)) lines.push(`· ${decision.question}（回复「总管 ${decision.options.map(item => item.value).join('/')}」）`);
    }
    if (recent.length > 0) {
      lines.push('', '最近几轮：');
      for (const run of recent.slice(0, 3)) {
        const state = run.status === 'done' ? '完成' : run.status === 'running' ? '运行中' : run.status === 'failed' ? '失败' : run.status;
        lines.push(`· ${run.workspace ?? ''} 第 ${run.round} 轮 · ${state}${run.result ? `：${oneLine(run.result, 100)}` : run.error ? `：${oneLine(run.error, 100)}` : ''}`);
      }
    }
    return lines.join('\n');
  }

  async function snapshot(owner) {
    const orders = list(owner);
    const decisions = listDecisions(owner);
    const recent = runs(owner, 10);
    let activity = [];
    try {
      const base = await baseline();
      const { items } = await sessionController.list({}, AbortSignal.timeout(4000));
      activity = (base.items ?? []).map(workspace => {
        const related = (items ?? []).filter(session =>
          (workspace.sessionIds ?? []).includes(session.sessionId) || session.cwd === workspace.path);
        return {
          title: workspace.title,
          path: workspace.path,
          running: related.filter(session => session.running).length,
          sessions: related.length,
          lastActive: related.reduce((latest, session) => Math.max(latest, session.updatedAt ?? 0), 0),
        };
      });
    } catch (error) {
      logger?.debug?.('[steward] snapshot activity failed: %s', error?.message ?? error);
    }
    return { orders, decisions, runs: recent, activity, lastTick };
  }

  function owns(sessionId) {
    return [...activeRuns.values()].some(entry => entry.sessionId === sessionId);
  }

  function shouldAutoApprove(sessionId, toolName) {
    const entry = [...activeRuns.values()].find(item => item.sessionId === sessionId);
    if (!entry || !entry.order.auto_approve) return false;
    return options.autoApproveTools.includes(toolName);
  }

  function recordAutoApproval(sessionId, toolName, reason) {
    const entry = [...activeRuns.values()].find(item => item.sessionId === sessionId);
    if (!entry) return;
    logger?.info?.('[steward] auto-approved %s for %s (%s)', toolName, entry.run.id, oneLine(reason ?? '', 80));
  }

  function noteApproval(sessionId, toolName, reason) {
    const entry = [...activeRuns.values()].find(item => item.sessionId === sessionId);
    if (!entry) return false;
    const key = `${entry.run.id}:${toolName}:${oneLine(reason ?? '', 80)}`;
    if (seenApprovals.has(key)) return false;
    seenApprovals.add(key);
    emitNotice({
      owner: entry.order.owner, kind: 'approval', title: '总管在等你确认', priority: 'high',
      text: `「${entry.order.workspace}」第 ${entry.run.round} 轮要执行 ${toolName}${reason ? `：${oneLine(reason, 200)}` : ''}。请在 DSH 桌面批准，或回复「总管暂停」先停下。`,
      orderId: entry.order.id, runId: entry.run.id,
    });
    return true;
  }

  function noteQuestion(sessionId, questions) {
    const entry = [...activeRuns.values()].find(item => item.sessionId === sessionId);
    if (!entry) return false;
    const first = Array.isArray(questions) ? questions[0] : undefined;
    if (!first) return false;
    // 提问暂时只能在桌面回答；这里只提醒，不伪造一个能替她回答的决策。
    emitNotice({
      owner: entry.order.owner, kind: 'question', title: '总管在问你', priority: 'high',
      text: `「${entry.order.workspace}」第 ${entry.run.round} 轮在问你：${oneLine(first.question ?? first, 400)}\n请在 DSH 桌面回答，或回「总管暂停」。`,
      orderId: entry.order.id, runId: entry.run.id,
    });
    return true;
  }

  function notifications(owner) {
    return query.notices.all(owner).map(row => ({
      id: row.id, kind: row.kind, title: row.title, text: row.text,
      priority: row.priority, created: row.created, orderId: row.order_id, runId: row.run_id,
    }));
  }

  function ack(owner, id) {
    db.prepare('UPDATE notices SET delivered=1 WHERE owner=? AND id=?').run(owner, id ?? '');
    return { ok: true };
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    timer = undefined;
    for (const entry of activeRuns.values()) entry.controller.abort();
    activeRuns.clear();
    lifetime.abort();
    db.close();
  }

  return {
    create, list, runs, control, decide, brief, snapshot,
    decisions: listDecisions, notifications, ack,
    owns, shouldAutoApprove, recordAutoApproval, noteApproval, noteQuestion, tick, start, close,
    lastTick: () => lastTick,
    isAutoApprovable: tool => options.autoApproveTools.includes(tool),
    options,
    nowIso,
  };
}
