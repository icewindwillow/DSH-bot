import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildContinuePrompt,
  createTaskCenter,
  measureTasks,
  progressFromProjections,
  shortTaskId,
} from '../plugins/owner-dsh/task-center.mjs';

function fakeWorkspaces(workspace) {
  return {
    follow() {
      let done = false;
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (done) return { done: true, value: undefined };
          done = true;
          return { done: false, value: { type: 'baseline', value: { items: [workspace], archivedSessionIds: [] } } };
        },
        async return() {
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function fakeSessions({ items, projections, events }) {
  const prompts = [];
  return {
    prompts,
    async list() {
      return { items };
    },
    async projections({ sessionId }) {
      return { kind: 'sequenced', asOfSeq: 1, values: projections(sessionId) };
    },
    async events() {
      return { records: events ?? [], cursor: 10 };
    },
    async prompt(request) {
      prompts.push(request);
      return { accepted: true };
    },
  };
}

function tree(progressTasks) {
  return {
    timeline: {
      trees: [{
        id: 'tree-1', title: '测试任务树', createdAt: 1, lastTaskUpdate: 2,
        tasks: progressTasks,
      }],
      activeTreeId: 'tree-1',
    },
  };
}

const doneTask = (id, weight = 1) => ({
  id, parent: null, title: id, status: 'done', done: [1, 1], timeShare: weight, remaining: 0,
});
const pendingTask = (id, weight = 1) => ({
  id, parent: null, title: id, status: 'pending', done: [0, 1], timeShare: weight, remaining: null,
});

test('timeline progress uses the same weighted math as the Timeline plugin', () => {
  const measured = measureTasks([
    doneTask('a', 3),
    pendingTask('b', 1),
  ]);
  assert.equal(measured.progress, 0.75);
  assert.equal(measured.leaves, 2);
  assert.equal(measured.doneLeaves, 1);

  const nested = measureTasks([
    { id: 'g', parent: null, title: 'g', status: 'active', done: [0, 1], timeShare: 1 },
    { id: 'a', parent: 'g', title: 'a', status: 'done', done: [1, 1], timeShare: 1 },
    { id: 'b', parent: 'g', title: 'b', status: 'pending', done: [0, 1], timeShare: 1 },
  ]);
  assert.equal(nested.progress, 0.5);
  assert.equal(nested.leaves, 2);
});

test('projection progress falls back from timeline to todos and stats', () => {
  const timeline = progressFromProjections(tree([doneTask('a'), doneTask('b')]));
  assert.equal(timeline.source, 'timeline');
  assert.equal(timeline.progress, 1);
  assert.equal(timeline.progressText, '已完成 2/2 项');

  const todos = progressFromProjections({ todos: [
    { content: '一', status: 'completed' },
    { content: '二', status: 'pending' },
  ] });
  assert.equal(todos.source, 'todos');
  assert.equal(todos.progress, 0.5);

  const stats = progressFromProjections({ sessionStats: { lastTurn: 3, steps: 42 } });
  assert.equal(stats.source, 'stats');
  assert.equal(stats.progress, null);
  assert.equal(stats.progressText, '第 3 轮 · 42 步');
});

test('short ids are stable and prompt keeps the recorded progress', () => {
  assert.match(shortTaskId('session-abc'), /^[a-f0-9]{8}$/u);
  assert.equal(shortTaskId('session-abc'), shortTaskId('session-abc'));
  const prompt = buildContinuePrompt(
    { title: '修任务中心', progress_text: '已完成 3/7 项' },
    '先把测试跑完',
  );
  assert.match(prompt, /修任务中心/u);
  assert.match(prompt, /已完成 3\/7 项/u);
  assert.match(prompt, /先把测试跑完/u);
  assert.match(prompt, /不要重建任务树/u);
});

test('task center reports progress, notifies completion once and can continue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-center-'));
  const sessionId = 'session-11111111-1111-4111-8111-111111111111';
  const workspace = {
    workspaceId: 'w1', title: 'QQ 机器人', path: '/repo/qq', sessionIds: [sessionId],
  };
  let progressTasks = [doneTask('a'), pendingTask('b')];
  let running = true;
  let updatedAt = 1000;
  const sessions = fakeSessions({
    items: [{
      sessionId,
      get running() { return running; },
      get updatedAt() { return updatedAt; },
      projections: { values: { title: '统一任务通知' } },
    }],
    projections: () => ({
      ...tree(progressTasks),
      title: '统一任务通知',
      sessionStats: { lastTurn: 1, steps: 8 },
    }),
    events: [{ type: 'event', event: {
      type: 'assistant/message', seq: 9, data: { message: { content: [{ type: 'text', text: '做完了' }] } },
    } }],
  });
  const notices = [];
  const center = createTaskCenter({
    dbPath: join(dir, 'task-center.sqlite'),
    sessions,
    workspaces: fakeWorkspaces(workspace),
    owner: async () => 'owner-openid',
    notify: notice => { notices.push(notice); },
    now: () => 5000,
  });
  try {
    await center.tick();
    let view = await center.overview();
    assert.equal(view.totals.running, 1);
    assert.equal(view.workspaces[0].tasks[0].progress, 0.5);
    assert.equal(center.notifications('owner-openid').length, 0);
    assert.equal(notices.length, 0);

    progressTasks = [doneTask('a'), doneTask('b')];
    updatedAt = 2000;
    await center.tick();
    view = await center.overview();
    assert.equal(view.workspaces[0].tasks[0].progress, 1);
    assert.equal(center.notifications('owner-openid').length, 0, 'still-running tree must not notify yet');

    running = false;
    updatedAt = 3000;
    await center.tick();
    view = await center.overview();
    assert.equal(view.workspaces[0].tasks[0].state, 'done');
    assert.equal(center.notifications('owner-openid').length, 1);
    const notice = center.notifications('owner-openid')[0];
    assert.match(notice.title, /任务完成/u);
    assert.match(notice.text, /编号 [a-f0-9]{8}/u);
    assert.equal(notices.at(-1).source, 'task-center');

    await center.tick();
    assert.equal(center.notifications('owner-openid').length, 1, 'completion must not repeat');

    const latestView = await center.overview();
    const id = latestView.workspaces[0].tasks[0].id;
    const task = await center.continueTask({ target: id, text: '再把文档补一下' });
    assert.equal(task.running, true);
    assert.equal(sessions.prompts.length, 1);
    assert.match(sessions.prompts[0].content[0].text, /再把文档补一下/u);
    await assert.rejects(() => center.continueTask({ target: id }), error => error.code === 'task-running');

    center.ack('owner-openid', notice.id);
    assert.equal(center.notifications('owner-openid').length, 0);
  } finally {
    center.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('task center resolves a workspace name and latest completed task', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-center-'));
  const sessionId = 'session-22222222-2222-4222-8222-222222222222';
  const workspace = {
    workspaceId: 'w2', title: '小易 · 委派任务区', path: '/repo/delegation', sessionIds: [sessionId],
  };
  const sessions = fakeSessions({
    items: [{ sessionId, running: false, updatedAt: 1000, projections: { values: { title: '海报制作' } } }],
    projections: () => tree([doneTask('a')]),
    events: [],
  });
  const center = createTaskCenter({
    dbPath: join(dir, 'task-center.sqlite'),
    sessions,
    workspaces: fakeWorkspaces(workspace),
    owner: async () => 'owner-openid',
    notify: () => {},
    now: () => 5000,
  });
  try {
    await center.tick();
    await center.tick();
    const task = center.resolveTask('小易 · 委派任务区');
    assert.equal(task.title, '海报制作');
    assert.equal(task.state, 'done');
  } finally {
    center.close();
    await rm(dir, { recursive: true, force: true });
  }
});
