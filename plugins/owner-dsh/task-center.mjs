/**
 * 任务中心：把所有 DSH 工作区的任务汇总成一份清单。
 *
 * 住桌面 DSH 进程里，只做三件事：
 * 1. 周期扫描所有工作区的会话，读 Timeline 投影算出每个任务的进度；
 * 2. 任务完成（任务树 100%，或一轮跑完）时落一条通知，QQ 侧轮询后私聊发给主人；
 * 3. 接受「继续某个任务」的指令，把续跑 prompt 发回原会话。
 *
 * 小易自己不写文件，也不替任务拍板；它只是任务区的值班员。
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const shortIdPattern = /^[a-f0-9]{8}$/u;
const sessionIdPattern = /^session-[A-Za-z0-9-]{8,}$/u;
const dayMs = 24 * 60 * 60_000;
const weekMs = 7 * dayMs;
const maxResult = 700;
const maxTasksPerWorkspace = 6;
const maxWorkspaces = 8;
const systemTitle = /^(?:总管\s*·|小易委派\s)/u;

const clip = (value, limit = 400) => [...String(value ?? '').replace(/\r\n?/gu, '\n').trim()]
  .slice(0, limit).join('');
const oneLine = (value, limit = 160) => clip(value, limit).replace(/\s+/gu, ' ').trim();
const finite = value => Number.isFinite(Number(value)) ? Number(value) : undefined;

function ratio(done) {
  if (!Array.isArray(done) || done.length < 2) return 0;
  const part = Number(done[0]);
  const total = Number(done[1]);
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(1, Math.max(0, part / total));
}

function weightOf(task) {
  const share = Number(task?.timeShare);
  return Number.isFinite(share) && share > 0 ? share : 1;
}

function groupStatus(states) {
  if (!states.length) return 'pending';
  if (states.every(state => state === 'done')) return 'done';
  if (states.includes('active')) return 'active';
  if (states.includes('blocked')) return 'blocked';
  if (states.includes('paused')) return 'paused';
  return 'pending';
}

/**
 * 按时间线插件同一套权重口径，测量整棵树、每个任务和叶子的进度。
 * 分组任务的进度由子任务按 timeShare 加权；顶层任务同样按权重比较。
 */
export function measureTasks(tasks) {
  const live = (Array.isArray(tasks) ? tasks : []).filter(task => task && task.status !== 'retired');
  const children = new Map();
  for (const task of live) {
    const parent = task.parent ?? null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(task);
  }
  const measured = new Map();

  const visit = id => {
    const rows = children.get(id);
    if (!rows?.length) return undefined;
    const values = rows.map(task => {
      const child = visit(task.id);
      const value = child ?? {
        progress: task.status === 'done' ? 1 : ratio(task.done),
        status: task.status,
      };
      measured.set(task.id, value);
      return { task, value };
    });
    const largest = Math.max(...values.map(({ task }) => weightOf(task)));
    const total = values.reduce((sum, { task }) => sum + weightOf(task) / largest, 0);
    const status = groupStatus(values.map(({ value }) => value.status));
    const progress = status === 'done'
      ? 1
      : Math.min(0.9999, values.reduce(
        (sum, { task, value }) => sum + (weightOf(task) / largest) * value.progress,
        0,
      ) / total);
    return { progress, status };
  };

  const root = visit(null) ?? { progress: 0, status: 'pending' };
  const leaves = live.filter(task => !(children.get(task.id)?.length));
  const doneLeaves = leaves.filter(task => task.status === 'done').length;
  const active = live.filter(task => task.status === 'active');
  const blocked = live.filter(task => task.status === 'blocked');
  const paused = live.filter(task => task.status === 'paused');
  const current = active[0] ?? live.find(task => task.status === 'pending') ?? paused[0];
  return {
    progress: root.progress,
    status: root.status,
    leaves: leaves.length,
    doneLeaves,
    activeTitles: active.map(task => task.title).filter(Boolean),
    blockedTitles: blocked.map(task => task.title).filter(Boolean),
    pausedTitles: paused.map(task => task.title).filter(Boolean),
    currentTitle: current?.title ?? '',
    groups: measured,
  };
}

function pickTree(timeline) {
  const trees = (Array.isArray(timeline?.trees) ? timeline.trees : [])
    .filter(tree => tree && Array.isArray(tree.tasks) && tree.tasks.some(task => task?.status !== 'retired'));
  if (!trees.length) return undefined;
  const active = trees.find(tree => tree.id === timeline?.activeTreeId);
  if (active) return active;
  return [...trees].sort((left, right) =>
    Number(right.lastTaskUpdate ?? right.createdAt ?? 0) - Number(left.lastTaskUpdate ?? left.createdAt ?? 0))[0];
}

/**
 * 从会话投影里取一份统一的进度口径：
 * Timeline 任务树优先，其次旧待办清单，最后只报轮次/步数。
 */
export function progressFromProjections(values = {}) {
  const tree = pickTree(values?.timeline);
  if (tree) {
    const measured = measureTasks(tree.tasks);
    return {
      source: 'timeline',
      treeId: tree.id,
      treeTitle: tree.title,
      progress: measured.progress,
      status: measured.status,
      progressText: measured.leaves ? `已完成 ${measured.doneLeaves}/${measured.leaves} 项` : '',
      ...measured,
    };
  }
  const todos = Array.isArray(values?.todos) ? values.todos.filter(Boolean) : [];
  if (todos.length) {
    const done = todos.filter(item => ['completed', 'done'].includes(item.status)).length;
    const active = todos.filter(item => ['in_progress', 'active', 'working'].includes(item.status));
    const blocked = todos.filter(item => item.status === 'blocked');
    const status = done === todos.length ? 'done' : active.length ? 'active' : blocked.length ? 'blocked' : 'pending';
    return {
      source: 'todos',
      progress: status === 'done' ? 1 : done / todos.length,
      status,
      leaves: todos.length,
      doneLeaves: done,
      activeTitles: active.map(item => item.content ?? item.title ?? '').filter(Boolean),
      blockedTitles: blocked.map(item => item.content ?? item.title ?? '').filter(Boolean),
      pausedTitles: [],
      currentTitle: (active[0] ?? todos.find(item => item.status === 'pending'))?.content ?? '',
      progressText: `已完成 ${done}/${todos.length} 项`,
    };
  }
  const stats = values?.sessionStats;
  if (stats && Number.isFinite(Number(stats.lastTurn))) {
    return {
      source: 'stats',
      progress: null,
      status: 'unknown',
      leaves: 0,
      doneLeaves: 0,
      activeTitles: [],
      blockedTitles: [],
      pausedTitles: [],
      currentTitle: '',
      progressText: `第 ${Number(stats.lastTurn)} 轮${Number(stats.steps) ? ` · ${Number(stats.steps)} 步` : ''}`,
    };
  }
  return {
    source: 'none',
    progress: null,
    status: 'unknown',
    leaves: 0,
    doneLeaves: 0,
    activeTitles: [],
    blockedTitles: [],
    pausedTitles: [],
    currentTitle: '',
    progressText: '',
  };
}

/** 会话短编号：稳定、够短，方便 QQ 里回「继续 8a2d739f」。 */
export function shortTaskId(sessionId) {
  return createHash('sha256').update(String(sessionId ?? '')).digest('hex').slice(0, 8);
}

export function buildContinuePrompt(row, instruction) {
  const request = oneLine(instruction, 600)
    || '接着上次的进度继续做，完成这一轮后汇报结果、证据和卡点。';
  const progress = oneLine(row?.progressText ?? row?.progress_text ?? '', 120);
  return [
    '【主人从 QQ 发来的续跑指令】',
    `请继续推进这个会话里的任务「${oneLine(row?.title ?? '', 100) || '当前任务'}」。`,
    progress ? `当前记录的进度：${progress}。` : '',
    `继续要求：${request}`,
    '沿用已有上下文和任务树进度，不要重建任务树，也不要假装完成；如果已经完成，先说明现状并等主人下一步。',
  ].filter(Boolean).join('\n');
}

export class TaskCenterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TaskCenterError';
    this.code = code;
    this.details = details;
  }
}

const taskColumns = [
  'session_id', 'short_id', 'workspace_id', 'workspace', 'path', 'title',
  'state', 'running', 'progress', 'source', 'progress_text', 'detail',
  'result', 'tree_id', 'tree_title', 'done', 'total', 'turn',
  'updated', 'checked', 'completed_at', 'completion_key', 'notified',
];

function rowFromDatabase(value) {
  return {
    session_id: value.session_id,
    short_id: value.short_id,
    workspace_id: value.workspace_id ?? '',
    workspace: value.workspace ?? '',
    path: value.path ?? '',
    title: value.title ?? '',
    state: value.state ?? 'idle',
    running: Number(value.running ?? 0),
    progress: value.progress === null || value.progress === undefined ? null : Number(value.progress),
    source: value.source ?? 'none',
    progress_text: value.progress_text ?? '',
    detail: value.detail ?? '',
    result: value.result ?? '',
    tree_id: value.tree_id ?? '',
    tree_title: value.tree_title ?? '',
    done: Number(value.done ?? 0),
    total: Number(value.total ?? 0),
    turn: value.turn === null || value.turn === undefined ? null : Number(value.turn),
    updated: Number(value.updated ?? 0),
    checked: Number(value.checked ?? 0),
    completed_at: value.completed_at === null || value.completed_at === undefined ? null : Number(value.completed_at),
    completion_key: value.completion_key ?? '',
    notified: Number(value.notified ?? 0),
  };
}

function taskView(row) {
  return {
    id: row.short_id,
    sessionId: row.session_id,
    workspaceId: row.workspace_id,
    workspace: row.workspace,
    title: row.title,
    state: row.running ? 'running' : row.state,
    running: Boolean(row.running),
    progress: row.progress,
    progressText: row.progress_text,
    detail: row.detail,
    result: row.result,
    treeTitle: row.tree_title,
    done: row.done,
    total: row.total,
    updated: row.updated,
    completedAt: row.completed_at,
    canContinue: !row.running,
  };
}

function sortTasks(rows) {
  return [...rows].sort((left, right) =>
    Number(right.running) - Number(left.running)
    || Number(right.state === 'blocked') - Number(left.state === 'blocked')
    || Number(right.completed_at ?? 0) - Number(left.completed_at ?? 0)
    || right.updated - left.updated);
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function createTaskCenter({
  dbPath,
  sessions,
  workspaces,
  notify,
  logger,
  owner,
  exclude,
  config = {},
  now = () => Date.now(),
} = {}) {
  if (!dbPath) throw new Error('task-center dbPath is required');
  if (!sessions) throw new Error('task-center sessions is required');
  if (!workspaces) throw new Error('task-center workspaces is required');

  const options = {
    tickMs: 15_000,
    ...config,
  };
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  chmodSync(dbPath, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS tasks (
      session_id TEXT PRIMARY KEY,
      short_id TEXT NOT NULL,
      workspace_id TEXT,
      workspace TEXT,
      path TEXT,
      title TEXT,
      state TEXT NOT NULL,
      running INTEGER NOT NULL DEFAULT 0,
      progress REAL,
      source TEXT,
      progress_text TEXT,
      detail TEXT,
      result TEXT,
      tree_id TEXT,
      tree_title TEXT,
      done INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      turn INTEGER,
      updated INTEGER NOT NULL,
      checked INTEGER NOT NULL,
      completed_at INTEGER,
      completion_key TEXT,
      notified INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS task_notices (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      created INTEGER NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0,
      session_id TEXT
    );
    CREATE INDEX IF NOT EXISTS tasks_workspace ON tasks(workspace_id, updated);
    CREATE INDEX IF NOT EXISTS tasks_short ON tasks(short_id);
    CREATE INDEX IF NOT EXISTS task_notices_owner ON task_notices(owner, delivered, created);
  `);

  const cache = new Map();
  for (const value of db.prepare('SELECT * FROM tasks').all()) {
    const row = rowFromDatabase(value);
    cache.set(row.session_id, row);
  }
  const store = db.prepare(`INSERT INTO tasks(${taskColumns.join(',')})
    VALUES(${taskColumns.map(() => '?').join(',')})
    ON CONFLICT(session_id) DO UPDATE SET
      ${taskColumns.filter(column => column !== 'session_id').map(column => `${column}=excluded.${column}`).join(',')}`);

  const lifetime = new AbortController();
  let timer;
  let ticking;
  let firstTickDone = false;
  let lastTickAt = 0;
  let lastError = null;
  let closed = false;

  const signal = (ms = 4000) => AbortSignal.any([lifetime.signal, AbortSignal.timeout(ms)]);

  function save(row) {
    cache.set(row.session_id, row);
    store.run(...taskColumns.map(column => row[column] ?? null));
  }

  async function workspaceBaseline() {
    const stream = workspaces.follow(signal())[Symbol.asyncIterator]();
    try {
      const first = await stream.next();
      if (first.value?.type !== 'baseline') throw new Error('读取工作区列表失败');
      return first.value.value ?? {};
    } finally {
      await stream.return?.();
    }
  }

  async function sessionProjections(sessionId) {
    try {
      const value = await sessions.projections({ sessionId }, signal());
      if (!value) return {};
      if (value.kind === 'sequenced' || value.kind === 'migration-required') return value.values ?? {};
      return {};
    } catch (error) {
      if (!['session/not-found', 'session/agent-busy'].includes(error?.code) && error?.name !== 'TimeoutError') {
        logger?.debug?.('task-center projections failed: %s', error?.message ?? error);
      }
      return {};
    }
  }

  async function latestTurn(sessionId) {
    try {
      const page = await sessions.events({ address: { kind: 'session', sessionId }, maxMessages: 24 }, signal());
      let reason;
      let result = '';
      for (const frame of page.records ?? []) {
        const event = frame?.type === 'event' ? frame.event : frame;
        if (!event?.type) continue;
        if (event.type === 'assistant/message' && !event.data?.interrupted) {
          const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
          const text = content.filter(part => part?.type === 'text').map(part => part.text).join('').trim();
          if (text) result = text;
        }
        if (event.type === 'turn/end') reason = event.data?.reason?.kind;
      }
      return { reason, result };
    } catch {
      return { reason: undefined, result: '' };
    }
  }

  function noticeText(row, view, failedReason) {
    const lines = [
      `「${row.title || '未命名任务'}」`,
      row.total ? `${row.progress_text || `已完成 ${row.done}/${row.total} 项`}` : '',
      failedReason ? `结束原因：${oneLine(failedReason, 300)}` : '',
      view.result ? clip(view.result, maxResult) : '这一轮结束了，但没有回传正文；可以到 DSH 会话里查看。',
      `编号 ${row.short_id}｜回复「继续 ${row.short_id}」接着推进`,
    ];
    return lines.filter(Boolean).join('\n');
  }

  async function noteCompletion(row, { failedReason } = {}) {
    const ownerPrincipal = typeof owner === 'function' ? await owner().catch(() => undefined) : owner;
    const failed = Boolean(failedReason);
    const title = `${failed ? '任务结束' : '任务完成'} · ${row.workspace || 'DSH'}`;
    const body = noticeText(row, row, failedReason);
    if (ownerPrincipal) {
      const id = randomUUID().replaceAll('-', '').slice(0, 12);
      db.prepare(`INSERT INTO task_notices(id,owner,kind,title,text,priority,created,session_id)
        VALUES(?,?,?,?,?,?,?,?)`)
        .run(id, ownerPrincipal, failed ? 'task-failed' : 'task-done', title, body,
          failed ? 'high' : 'normal', now(), row.session_id);
      db.prepare("DELETE FROM task_notices WHERE delivered=1 AND created<?").run(now() - 7 * dayMs);
    }
    try {
      void Promise.resolve(notify?.({
        source: 'task-center',
        title,
        text: body,
        priority: failed ? 'high' : 'normal',
        duration: failed ? 12000 : 9000,
      })).catch(error => logger?.debug?.('task-center notify failed: %s', error?.message ?? error));
    } catch (error) {
      logger?.debug?.('task-center notify threw: %s', error?.message ?? error);
    }
    row.notified = 1;
    row.completed_at = now();
    save(row);
  }

  async function refresh(item, workspace) {
    const previous = cache.get(item.sessionId);
    const values = await sessionProjections(item.sessionId);
    const info = progressFromProjections(values);
    const running = item.running === true;
    const title = oneLine(
      item.projections?.values?.title
      ?? values?.title
      ?? previous?.title
      ?? '未命名会话',
      90,
    ) || '未命名会话';
    if (systemTitle.test(title)) return undefined;
    if (!previous && !running && Number(item.updatedAt ?? 0) < now() - weekMs) return undefined;

    const turn = finite(values?.sessionStats?.lastTurn) ?? previous?.turn ?? null;
    const detail = [
      info.activeTitles.length ? `${running ? '正在' : '停在'}：${info.activeTitles.slice(0, 2).join('、')}` : '',
      !info.activeTitles.length && info.currentTitle ? `下一步：${info.currentTitle}` : '',
      info.blockedTitles.length ? `卡住：${info.blockedTitles.slice(0, 2).join('、')}` : '',
    ].filter(Boolean).join(' · ');

    let state = running
      ? 'running'
      : info.status === 'blocked'
        ? 'blocked'
        : info.progress !== null && info.progress >= 1
          ? 'done'
          : 'idle';

    const row = {
      session_id: item.sessionId,
      short_id: previous?.short_id ?? shortTaskId(item.sessionId),
      workspace_id: workspace.workspaceId ?? '',
      workspace: oneLine(workspace.title, 80) || '未命名工作区',
      path: workspace.path ?? item.cwd ?? '',
      title,
      state: previous?.state ?? 'idle',
      running: running ? 1 : 0,
      progress: info.progress,
      source: info.source,
      progress_text: clip(info.progressText, 120),
      detail: clip(detail, 240),
      result: previous?.result ?? '',
      tree_id: info.treeId ?? '',
      tree_title: oneLine(info.treeTitle ?? '', 120),
      done: info.doneLeaves ?? 0,
      total: info.leaves ?? 0,
      turn,
      updated: Number(item.updatedAt ?? 0),
      checked: now(),
      completed_at: previous?.completed_at ?? null,
      completion_key: previous?.completion_key ?? '',
      notified: previous?.notified ?? 0,
    };

    // 新的一轮或任务树回退时，清掉上一轮的完成标记，允许再次通知。
    const progressReset = info.progress !== null && info.progress < 1
      && previous?.progress !== null && previous?.progress !== undefined && Number(previous.progress) >= 1;
    const restarted = running && !previous?.running;
    if (progressReset || (restarted && previous?.completed_at)) {
      row.completed_at = null;
      row.completion_key = null;
      row.notified = 0;
      row.result = '';
    }

    let completion;
    const notifyNow = firstTickDone && previous;
    // 任务树到 100% 时如果这一轮还在跑，先记完成状态、等收尾结束再播报，
    // 这样通知里带的是最终回复，而不是半途的中间消息。
    const treeKey = info.progress !== null && info.progress >= 1
      ? `tree:${info.treeId ?? `${row.workspace}:${row.title}`}:done` : '';
    if (treeKey && !running) {
      if (notifyNow && row.completion_key !== treeKey) {
        completion = { failedReason: undefined, key: treeKey };
      } else if (!notifyNow) {
        row.completion_key = treeKey;
      }
    } else if (notifyNow && info.progress === null && !running
      && turn !== null && previous.turn !== null && turn > Number(previous.turn)) {
      const outcome = await latestTurn(item.sessionId);
      row.result = clip(outcome.result || row.result, maxResult);
      const failed = ['error', 'aborted', 'interrupted'].includes(outcome.reason);
      completion = {
        failedReason: failed ? (outcome.reason ?? '这一轮没有正常结束') : undefined,
        key: `turn:${turn}`,
      };
    }

    if (info.progress !== null && info.progress >= 1) {
      row.state = 'done';
      if (row.result === '' && previous?.result) row.result = previous.result;
    } else if (state === 'done') {
      row.state = 'idle';
    } else {
      row.state = state;
    }
    save(row);

    if (completion) {
      row.completion_key = completion.key ?? `turn:${turn ?? 0}`;
      // 完成通知尽量带这一轮最后的正文，而不是上一轮留下的旧结果。
      const outcome = await latestTurn(item.sessionId);
      if (outcome.result) row.result = clip(outcome.result, maxResult);
      await noteCompletion(row, completion);
      row.state = 'done';
      save(row);
    }
    return row;
  }

  async function tick() {
    if (closed) return { updated: 0 };
    if (ticking) return ticking;
    ticking = (async () => {
      const snapshot = await workspaceBaseline();
      const list = await sessions.list({}, signal());
      const archived = new Set(snapshot.archivedSessionIds ?? []);
      const bySession = new Map();
      const items = Array.isArray(snapshot.items) ? snapshot.items : [];
      for (const workspace of items) {
        for (const sessionId of workspace.sessionIds ?? []) bySession.set(sessionId, workspace);
      }
      const candidates = [];
      for (const item of list.items ?? []) {
        if (!item?.sessionId || archived.has(item.sessionId)) continue;
        if (item.parentSessionId || item.origin) continue;
        if (item.blank || item.formatStatus === 'migration-required') continue;
        if (exclude?.(item.sessionId, item)) continue;
        const workspace = bySession.get(item.sessionId)
          ?? items.find(entry => entry.path && entry.path === item.cwd);
        if (!workspace) continue;
        const updated = Number(item.updatedAt ?? 0);
        if (!item.running && updated && now() - updated > weekMs) continue;
        const titleHint = item.projections?.values?.title;
        if (titleHint && systemTitle.test(titleHint)) continue;
        const previous = cache.get(item.sessionId);
        // 进程重启后的第一轮把每条都重读一遍，避免上次进程留下的 running/文案过期。
        if (firstTickDone && !item.running && previous && previous.updated === updated
          && previous.running === 0 && previous.title === (titleHint ?? previous.title)) continue;
        candidates.push({ item, workspace });
      }
      const updated = await mapLimit(candidates, 4, async ({ item, workspace }) => {
        try {
          return await refresh(item, workspace) ? 1 : 0;
        } catch (error) {
          if (!['session/not-found', 'session/agent-busy'].includes(error?.code)) {
            logger?.debug?.('task-center refresh failed: %s', error?.message ?? error);
          }
          return 0;
        }
      });
      firstTickDone = true;
      lastTickAt = now();
      lastError = null;
      return { updated: updated.reduce((sum, value) => sum + value, 0) };
    })().catch(error => {
      lastError = oneLine(error?.message ?? error, 300);
      if (!lifetime.signal.aborted && error?.name !== 'TimeoutError') {
        logger?.debug?.('task-center tick failed: %s', lastError);
      }
      return { updated: 0, error: lastError };
    }).finally(() => { ticking = undefined; });
    return ticking;
  }

  function buildOverview() {
    const cutoff = now() - dayMs;
    const rows = [...cache.values()].filter(row => row.workspace
      && (row.running || Number(row.updated ?? 0) >= cutoff || Number(row.completed_at ?? 0) >= cutoff));
    const grouped = new Map();
    for (const row of rows) {
      if (!grouped.has(row.workspace)) grouped.set(row.workspace, []);
      grouped.get(row.workspace).push(row);
    }
    const workspaces = [...grouped.entries()]
      .map(([title, entries]) => {
        const sorted = sortTasks(entries);
        return {
          title,
          path: sorted[0]?.path ?? '',
          running: sorted.filter(row => row.running).length,
          updatedAt: sorted.reduce((latest, row) => Math.max(latest, row.updated), 0),
          tasks: sorted.slice(0, maxTasksPerWorkspace).map(taskView),
          more: Math.max(0, sorted.length - maxTasksPerWorkspace),
        };
      })
      .sort((left, right) => right.running - left.running || right.updatedAt - left.updatedAt)
      .slice(0, maxWorkspaces);
    const visibleTasks = rows.filter(row => row.running || Number(row.completed_at ?? 0) >= cutoff
      || Number(row.updated ?? 0) >= cutoff);
    return {
      status: 'ok',
      generatedAt: now(),
      totals: {
        workspaces: workspaces.length,
        tasks: visibleTasks.length,
        running: visibleTasks.filter(row => row.running).length,
        completed: visibleTasks.filter(row => row.completed_at && Number(row.completed_at) >= cutoff).length,
      },
      workspaces,
    };
  }

  async function overview() {
    if (now() - lastTickAt > 3000) await tick();
    return buildOverview();
  }

  function resolveTask(target) {
    const key = String(target ?? '').trim().replace(/^[#号\s]+/u, '');
    const rows = [...cache.values()].filter(row => row.workspace);
    if (!key) {
      return sortTasks(rows.filter(row => row.completed_at))[0]
        ?? sortTasks(rows)[0];
    }
    if (shortIdPattern.test(key)) {
      return rows.find(row => row.short_id === key);
    }
    if (sessionIdPattern.test(key)) {
      return rows.find(row => row.session_id === key);
    }
    const wanted = key.normalize('NFKC').toLocaleLowerCase().replace(/(?:工作区|任务)$/u, '').trim();
    if (!wanted) return sortTasks(rows.filter(row => row.completed_at))[0] ?? sortTasks(rows)[0];
    const exact = rows.filter(row => row.workspace.normalize('NFKC').toLocaleLowerCase() === wanted
      || basename(row.path || '').normalize('NFKC').toLocaleLowerCase() === wanted);
    const matched = exact.length ? exact : rows.filter(row =>
      row.workspace.normalize('NFKC').toLocaleLowerCase().includes(wanted));
    const names = [...new Set(matched.map(row => row.workspace))];
    if (!matched.length) throw new TaskCenterError('task-not-found', '找不到这个任务区。', { target: key });
    if (names.length > 1) {
      throw new TaskCenterError('workspace-ambiguous', `匹配到几个工作区：${names.join('、')}。`, { names });
    }
    return sortTasks(matched)[0];
  }

  async function continueTask({ target, text: instruction } = {}) {
    const row = resolveTask(target);
    if (!row) throw new TaskCenterError('no-task', '现在没有可以继续的任务。');
    if (row.running) {
      throw new TaskCenterError('task-running', `「${row.workspace} · ${row.title}」还在跑。`, { task: taskView(row) });
    }
    const prompt = buildContinuePrompt(row, instruction);
    await sessions.prompt({
      requestId: `qqbot-task-center-${randomUUID()}`,
      sessionId: row.session_id,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    }, signal(5000));
    row.running = 1;
    row.state = 'running';
    row.completed_at = null;
    row.completion_key = null;
    row.notified = 0;
    row.result = '';
    row.checked = now();
    save(row);
    logger?.info?.('[task-center] continue %s (%s)', row.short_id, oneLine(row.title, 60));
    return taskView(row);
  }

  function detail(target) {
    const row = resolveTask(target);
    if (!row) return undefined;
    return taskView(row);
  }

  function notifications(ownerPrincipal) {
    return db.prepare(`SELECT * FROM task_notices WHERE owner=? AND delivered=0 ORDER BY created LIMIT 20`)
      .all(ownerPrincipal ?? '')
      .map(row => ({
        id: row.id, kind: row.kind, title: row.title, text: row.text,
        priority: row.priority, created: row.created,
      }));
  }

  function ack(ownerPrincipal, id) {
    db.prepare('UPDATE task_notices SET delivered=? WHERE owner=? AND id=?').run(now(), ownerPrincipal ?? '', id ?? '');
    return { ok: true };
  }

  function start() {
    if (closed || timer) return;
    timer = setInterval(() => { void tick(); }, options.tickMs);
    timer.unref?.();
    setTimeout(() => { void tick(); }, 2500).unref?.();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    lifetime.abort();
    db.close();
  }

  return {
    start, close, tick, overview, continueTask, detail, notifications, ack,
    resolveTask,
    lastTick: () => ({ at: lastTickAt, error: lastError, build: 'task-center-6' }),
    options,
  };
}
