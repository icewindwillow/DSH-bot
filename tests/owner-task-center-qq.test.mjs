import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatTaskDetail,
  formatTaskOverview,
  handleTaskCenter,
  parseTaskCenter,
  progressBar,
  startTaskCenterNotifier,
} from '../plugins/owner-dsh/qq-task-center.mjs';

const sample = {
  status: 'ok',
  totals: { workspaces: 2, tasks: 3, running: 1, completed: 1 },
  workspaces: [
    {
      title: 'QQ 机器人',
      running: 1,
      tasks: [
        {
          id: '8a2d739f', workspace: 'QQ 机器人', title: '统一任务通知', state: 'running',
          running: true, progress: 0.62, progressText: '已完成 3/5 项',
          detail: '正在：实现任务中心', canContinue: false,
        },
        {
          id: '4c4e9cf9', workspace: 'QQ 机器人', title: '文档更新', state: 'done',
          running: false, progress: 1, progressText: '已完成 2/2 项',
          completedAt: 1795841474240, canContinue: true,
        },
      ],
    },
    {
      title: 'SimDM',
      running: 0,
      tasks: [{
        id: 'd17c773c', workspace: 'SimDM', title: '跑实机', state: 'blocked',
        running: false, progress: 0.3, progressText: '已完成 3/10 项',
        detail: '卡住：等待审批', canContinue: true,
      }],
    },
  ],
};

test('QQ parser recognizes overview, detail and continue without hijacking chat', () => {
  const overview = [
    '看看现在任务怎么样了',
    '任务总览',
    '所有工作区的任务进度',
    '当前所有工作区的任务进度如何',
    '现在都在跑什么任务',
    '任务都怎么样了',
    '/tasks',
  ];
  for (const text of overview) assert.deepEqual(parseTaskCenter(text), { operation: 'overview' }, text);

  assert.deepEqual(parseTaskCenter('继续 8a2d739f'), { operation: 'continue', target: '8a2d739f' });
  assert.deepEqual(parseTaskCenter('继续#8a2d739f'), { operation: 'continue', target: '8a2d739f' });
  assert.deepEqual(parseTaskCenter('继续 QQ 机器人'), { operation: 'continue', target: 'QQ 机器人' });
  assert.deepEqual(parseTaskCenter('继续推进 QQ 机器人'), { operation: 'continue', target: 'QQ 机器人' });
  assert.deepEqual(parseTaskCenter('让 QQ 机器人的任务继续'), { operation: 'continue', target: 'QQ 机器人' });
  assert.deepEqual(parseTaskCenter('让刚才那个任务继续'), { operation: 'continue' });
  assert.deepEqual(parseTaskCenter('继续推进'), { operation: 'continue' });
  assert.deepEqual(parseTaskCenter('任务详情 8a2d739f'), { operation: 'detail', target: '8a2d739f' });

  for (const text of ['你好呀', '任务现在怎么样了', '跟任务说：先别改', '继续', '帮我改一下登录按钮', '今天天气怎么样']) {
    assert.equal(parseTaskCenter(text), undefined, text);
  }
});

test('overview formats progress bars, workspace groups and continue hints', () => {
  assert.equal(progressBar(0.62), '▓▓▓▓▓▓░░░░');
  assert.equal(progressBar(1), '▓▓▓▓▓▓▓▓▓▓');
  assert.equal(progressBar(null), '');
  assert.equal(progressBar(undefined), '');
  const text = formatTaskOverview(sample);
  assert.match(text, /任务总览 · 2 个工作区 \/ 3 个任务（1 个在跑）/u);
  assert.match(text, /▸ QQ 机器人/u);
  assert.match(text, /统一任务通知/u);
  assert.match(text, /62%/u);
  assert.match(text, /编号 8a2d739f/u);
  assert.match(text, /继续 编号/u);
  assert.match(text, /▸ SimDM/u);

  const unknown = formatTaskOverview({
    totals: { workspaces: 1, tasks: 1, running: 0 },
    workspaces: [{ title: '智能音箱', tasks: [{
      id: 'e327b4d4', workspace: '智能音箱', title: '调低唤醒阈值', state: 'idle',
      running: false, progress: null, progressText: '',
    }] }],
  });
  assert.doesNotMatch(unknown, /░/u);
  assert.match(unknown, /等待继续/u);
});

test('detail renders one task and overview handles empty state', () => {
  const text = formatTaskDetail(sample.workspaces[0].tasks[0], sample.workspaces[0]);
  assert.match(text, /任务：统一任务通知/u);
  assert.match(text, /进度：62%/u);
  assert.match(text, /还在跑/u);
  assert.match(formatTaskOverview({ totals: {}, workspaces: [] }), /没有在跑的任务/u);
});

test('handler sends overview, detail and continue through the bridge', async () => {
  const calls = [];
  const bridge = async (method, path, actor, body) => {
    calls.push({ method, path, actor, body });
    if (path === '/tasks/overview') return { code: 200, body: sample };
    if (path === '/tasks/continue') {
      return {
        code: 200,
        body: {
          status: 'ok',
          task: {
            id: '8a2d739f', workspace: 'QQ 机器人', title: '统一任务通知', running: true,
          },
        },
      };
    }
    return { code: 404, body: { error: 'not-found' } };
  };
  const actor = { scope: 'c2c', sender: 'owner' };

  let reply = '';
  await handleTaskCenter({ operation: 'overview' }, { bridge, actor, reply: value => { reply = value; } });
  assert.match(reply, /任务总览/u);
  assert.equal(calls[0].path, '/tasks/overview');

  reply = '';
  await handleTaskCenter({ operation: 'detail', target: '4c4e9cf9' }, { bridge, actor, reply: value => { reply = value; } });
  assert.match(reply, /文档更新/u);
  assert.match(reply, /已完成/u);

  reply = '';
  await handleTaskCenter({ operation: 'continue', target: '8a2d739f' }, { bridge, actor, reply: value => { reply = value; } });
  assert.match(reply, /接着做了/u);
  const call = calls.at(-1);
  assert.equal(call.method, 'POST');
  assert.equal(call.body.target, '8a2d739f');
});

test('handler maps a running task rejection to a friendly reply', async () => {
  const bridge = async () => ({
    code: 400,
    body: { error: 'task-running', task: { title: '统一任务通知' } },
  });
  let reply = '';
  await handleTaskCenter({ operation: 'continue', target: '8a2d739f' }, {
    bridge, actor: { scope: 'c2c', sender: 'owner' }, reply: value => { reply = value; },
  });
  assert.match(reply, /还在跑/u);
});

test('notifier delivers queued task notices once and acks them', async () => {
  const sent = [];
  const acked = [];
  const bridge = async (method, path, actor, body) => {
    if (method === 'GET' && path === '/tasks/notifications') {
      return {
        code: 200,
        body: { notices: sent.length === 0 ? [{ id: 'n1', title: '任务完成 · QQ 机器人', text: '「统一任务通知」\n100%' }] : [] },
      };
    }
    if (method === 'POST' && path === '/tasks/ack') {
      acked.push(body.id);
      return { code: 200, body: { ok: true } };
    }
    return { code: 404, body: {} };
  };
  const bot = { async sendText(target, text) { sent.push({ target, text }); } };
  const stop = startTaskCenterNotifier({
    bot, bridge, loadAccess: async () => ({ owner: 'owner' }), intervalMs: 5,
  });
  await new Promise(resolve => setTimeout(resolve, 60));
  stop();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].target, { scope: 'c2c', targetId: 'owner' });
  assert.match(sent[0].text, /任务完成/u);
  assert.deepEqual(acked, ['n1']);
});
