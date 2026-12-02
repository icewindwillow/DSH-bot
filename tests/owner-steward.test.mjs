import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildRoundPrompt, createSteward, matchWorkspace } from '../plugins/owner-dsh/steward.mjs';

function queue() {
  const values = [];
  const waiters = [];
  let closed = false;
  return {
    push(value) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter.resolve({ value, done: false });
      else values.push(value);
    },
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (values.length) return { value: values.shift(), done: false };
          if (closed) return { value: undefined, done: true };
          return new Promise(resolve => waiters.push({ resolve }));
        },
        async return() { return { value: undefined, done: true }; },
      };
    },
  };
}

class FakeSessions {
  constructor({ clock, cwd, autoComplete = true }) {
    this.clock = clock;
    this.cwd = cwd;
    this.autoComplete = autoComplete;
    this.items = [];
    this.streams = new Map();
    this.prompts = [];
    this.renames = [];
    this.count = 0;
  }
  async list() { return { items: this.items.map(item => ({ ...item })) }; }
  async create({ workspaceId }) {
    const sessionId = `session-${++this.count}`;
    const item = { sessionId, cwd: this.cwd, workspaceId, running: false, updatedAt: this.clock.now(), blank: true };
    this.items.push(item);
    return { sessionId };
  }
  async rename({ sessionId, title }) { this.renames.push({ sessionId, title }); }
  observeEvent({ address }) {
    const stream = queue();
    this.streams.set(address.sessionId, stream);
    stream.push({ type: 'ready' });
    return stream;
  }
  async prompt({ sessionId, requestId, content }) {
    this.prompts.push({ sessionId, requestId, text: content[0].text });
    const stream = this.streams.get(sessionId);
    if (!stream) throw new Error('missing stream');
    const item = this.items.find(row => row.sessionId === sessionId);
    if (item) item.running = true;
    const turn = 1;
    stream.push({ type: 'event', event: { type: 'turn/start', data: { turn } } });
    stream.push({ type: 'event', event: { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } } });
    if (this.autoComplete) {
      stream.push({ type: 'event', event: { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: `第 ${this.count} 轮完成` }] } } } });
      stream.push({ type: 'event', event: { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } });
      if (item) { item.running = false; item.updatedAt = this.clock.now(); }
    }
  }
  close() { for (const stream of this.streams.values()) stream.close(); }
}

function fakeWorkspaces(path) {
  return {
    follow() {
      return (async function* () {
        yield {
          type: 'baseline',
          value: {
            items: [{ workspaceId: 'simdm', title: 'SimDM', path, sessionIds: [] }],
            archivedSessionIds: [],
          },
        };
      })();
    },
  };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'steward-test-'));
  const clock = { ms: Date.UTC(2026, 10, 27, 2, 0, 0), now() { return this.ms; } };
  const sessions = new FakeSessions({ clock, cwd: root, autoComplete: options.autoComplete ?? true });
  const notices = [];
  const steward = createSteward({
    dbPath: join(root, 'steward.sqlite'),
    sessionController: sessions,
    workspaceController: fakeWorkspaces(root),
    notify: payload => notices.push(payload),
    config: { tickMs: 1_000_000, failureLimit: 2 },
    now: () => clock.now(),
  });
  t.after(async () => {
    sessions.close();
    steward.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, clock, sessions, notices, steward };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('matchWorkspace prefers exact titles then unambiguous fuzzy matches', () => {
  const items = [
    { title: 'SimDM', path: '/a/SimDM' },
    { title: 'News', path: '/a/News' },
  ];
  assert.equal(matchWorkspace(items, 'simdm').workspace.title, 'SimDM');
  assert.equal(matchWorkspace(items, 'SIMDM').workspace.path, '/a/SimDM');
  assert.equal(matchWorkspace(items, '不存在').error, 'missing');
  assert.deepEqual(matchWorkspace([...items, { title: 'SimDM', path: '/b/SimDM' }], 'SimDM').error, 'ambiguous');
});

test('buildRoundPrompt keeps one round and forbids self-replication', () => {
  const prompt = buildRoundPrompt({
    workspace: 'SimDM', workspace_path: '/Users/me/SimDM', task: '跑 5 场实机', rounds_total: 5,
  }, { round: 2 });
  assert.match(prompt, /第 2\/5 轮/);
  assert.match(prompt, /只执行这 1 轮/);
  assert.match(prompt, /不要新建或修改常驻指令/);
  assert.match(prompt, /本轮只做其中 1 场（总第 2 场）/);
  assert.match(prompt, /跑 5 场实机/);
});

test('an order only starts after the workspace stays idle long enough', async t => {
  const { clock, sessions, steward, root } = await fixture(t);
  const order = await steward.create('owner', { workspace: 'SimDM', task: '跑一场实机', rounds: 2, idleMinutes: 10, cooldownMinutes: 5 });
  assert.equal(order.status, 'active');
  assert.equal(order.path, root);

  // 工作区里有人在跑：不开工。
  sessions.items.push({ sessionId: 'busy', cwd: root, running: true, updatedAt: clock.now() });
  await steward.tick();
  assert.equal(sessions.prompts.length, 0);

  // 人停了，但还不到 10 分钟静默：继续等。
  sessions.items[0].running = false;
  clock.ms += 5 * 60_000;
  await steward.tick();
  assert.equal(sessions.prompts.length, 0);

  // 静默够了：开工。
  clock.ms += 6 * 60_000;
  const result = await steward.tick();
  assert.equal(result.started.length, 1);
  assert.equal(sessions.prompts.length, 1);
  assert.match(sessions.prompts[0].text, /第 1\/2 轮/);
  await wait(20);

  const [run] = steward.runs('owner');
  assert.equal(run.status, 'done');
  assert.match(run.result, /轮完成/);
  const [updated] = steward.list('owner');
  assert.equal(updated.roundsDone, 1);
  assert.match((await steward.brief('owner')), /第 1\/2 轮/);
});

test('a finished order stops and reports completion', async t => {
  const { clock, sessions, steward, notices } = await fixture(t);
  await steward.create('owner', { workspace: 'SimDM', task: '跑一场实机', rounds: 1, idleMinutes: 3, cooldownMinutes: 5 });
  clock.ms += 10 * 60_000;
  await steward.tick();
  await wait(20);
  assert.equal(sessions.prompts.length, 1);
  const [order] = steward.list('owner');
  assert.equal(order.status, 'done');
  assert.ok(notices.some(notice => /全部完成/u.test(`${notice.title}${notice.text}`)));
});

test('failed rounds pause the order and create a decision', async t => {
  const { root, clock, sessions, steward, notices } = await fixture(t, { autoComplete: false });
  await steward.create('owner', { workspace: 'SimDM', task: '跑一场实机', rounds: 3, idleMinutes: 3, cooldownMinutes: 5 });
  clock.ms += 10 * 60_000;
  await steward.tick();
  const stream = [...sessions.streams.values()][0];
  // 人为结束这一轮为失败。
  const sessionId = [...sessions.streams.keys()][0];
  const current = sessions.items.find(item => item.sessionId === sessionId);
  if (current) current.running = false;
  stream.push({ type: 'event', event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '实机没起来' } } } } });
  await wait(30);
  assert.equal(steward.list('owner')[0].failures, 1);
  assert.equal(steward.list('owner')[0].status, 'active');

  // 第二次失败达到 failureLimit=2，暂停并进入决策。
  clock.ms += 10 * 60_000;
  await steward.tick();
  const second = [...sessions.streams.values()][1];
  const secondId = [...sessions.streams.keys()][1];
  const item = sessions.items.find(row => row.sessionId === secondId);
  if (item) item.running = false;
  second.push({ type: 'event', event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '又没起来' } } } } });
  await wait(30);
  const [order] = steward.list('owner');
  assert.equal(order.status, 'paused');
  assert.equal(order.failures, 2);
  const decisions = steward.decisions('owner');
  assert.equal(decisions.length, 1);
  assert.ok(notices.some(notice => /没跑完/u.test(notice.text)));

  steward.decide('owner', decisions[0].id, 'retry');
  assert.equal(steward.list('owner')[0].status, 'active');
  assert.equal(steward.decisions('owner').length, 0);
  assert.ok(root);
});

test('pause and cancel are idempotent for the owner', async t => {
  const { steward } = await fixture(t);
  const order = await steward.create('owner', { workspace: 'SimDM', task: '跑一场实机', rounds: 2 });
  assert.equal(steward.control('owner', order.id, 'pause').status, 'paused');
  assert.equal(steward.control('owner', order.id, 'resume').status, 'active');
  assert.equal(steward.control('owner', order.id, 'cancel').status, 'cancelled');
  assert.throws(() => steward.control('other', order.id, 'pause'), /找不到/u);
});

test('a multi-round order advances one round per idle window', async t => {
  const { clock, sessions, steward } = await fixture(t);
  await steward.create('owner', { workspace: 'SimDM', task: '跑一场实机', rounds: 2, idleMinutes: 3, cooldownMinutes: 5 });
  clock.ms += 10 * 60_000;
  await steward.tick();
  await wait(20);
  let [order] = steward.list('owner');
  assert.equal(order.roundsDone, 1);
  assert.equal(order.status, 'active');

  // 冷却和静默都没到：不开第二场。
  clock.ms += 2 * 60_000;
  await steward.tick();
  assert.equal(sessions.prompts.length, 1);

  clock.ms += 6 * 60_000;
  await steward.tick();
  await wait(20);
  [order] = steward.list('owner');
  assert.equal(order.roundsDone, 2);
  assert.equal(order.status, 'done');
  assert.equal(sessions.prompts.length, 2);
  assert.match(sessions.prompts[1].text, /第 2\/2 轮/);
});

test('a restart marks interrupted runs and backs off instead of duplicating', async t => {
  const root = await mkdtemp(join(tmpdir(), 'steward-restart-'));
  const { DatabaseSync } = await import('node:sqlite');
  const clock = { ms: Date.UTC(2026, 10, 27, 4, 0, 0), now() { return this.ms; } };
  const sessions = new FakeSessions({ clock, cwd: root });
  const make = () => createSteward({
    dbPath: join(root, 'steward.sqlite'), sessionController: sessions,
    workspaceController: fakeWorkspaces(root), config: { tickMs: 1_000_000 }, now: () => clock.now(),
  });
  const first = make();
  const order = await first.create('owner', { workspace: 'SimDM', task: '跑一场实机', rounds: 2, cooldownMinutes: 5 });
  first.close();
  const db = new DatabaseSync(join(root, 'steward.sqlite'));
  db.prepare(`INSERT INTO runs(id,order_id,owner,round,session_id,status,started,workspace,title)
    VALUES('deadbeef',?,?,'1','session-old','running',?,?,?)`)
    .run(order.id, 'owner', clock.now(), 'SimDM', '总管 · SimDM · 第1/2轮');
  db.close();
  const second = make();
  t.after(async () => { second.close(); sessions.close(); await rm(root, { recursive: true, force: true }); });
  const [run] = second.runs('owner');
  assert.equal(run.status, 'failed');
  assert.match(run.error, /中断/);
  const [after] = second.list('owner');
  assert.equal(after.status, 'active');
  assert.equal(after.failures, 1);
  assert.ok(after.nextEligibleAt > clock.now());
});
