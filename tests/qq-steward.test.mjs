import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyStewardIntent, formatStewardBrief, handleStewardAction, parseStewardCommand,
} from '../plugins/owner-dsh/qq-steward.mjs';

test('natural standing-order phrasing becomes one order', () => {
  const action = parseStewardCommand('小易，帮我看着 SIMDM 工作区，当没有工作进行的时候，就安排一个新任务，给我跑 5 场实机');
  assert.deepEqual(action, { operation: 'order', workspace: 'SIMDM', task: '跑 5 场实机', rounds: 5 });
});

test('workspace names with spaces and idle windows survive', () => {
  const action = parseStewardCommand('盯着 QQ 机器人 工作区，空闲 10 分钟后跑两场实机');
  assert.equal(action.workspace, 'QQ 机器人');
  assert.equal(action.task, '跑两场实机');
  assert.equal(action.rounds, 2);
  assert.equal(action.idleMinutes, 10);
});

test('status, pause, resume, cancel and decide are recognized', () => {
  assert.deepEqual(parseStewardCommand('总管汇报'), { operation: 'status' });
  assert.deepEqual(parseStewardCommand('小易，总管现在怎么样了'), { operation: 'status' });
  assert.deepEqual(parseStewardCommand('总管停下'), { operation: 'pause' });
  assert.deepEqual(parseStewardCommand('总管继续'), { operation: 'resume' });
  assert.deepEqual(parseStewardCommand('小易，总管取消'), { operation: 'cancel' });
  assert.deepEqual(parseStewardCommand('小易，总管重试'), { operation: 'decide', answer: 'retry' });
});

test('ordinary chat and one-off DSH tasks are not hijacked', () => {
  assert.equal(parseStewardCommand('今天天气不错'), undefined);
  assert.equal(parseStewardCommand('帮我用 DSH 在 SIMDM 工作区 跑测试'), undefined);
  assert.equal(parseStewardCommand('小易，你在干嘛'), undefined);
});

test('brief prefers the desktop summary and falls back to structured rows', () => {
  assert.equal(formatStewardBrief({ brief: '我在盯：\n· SimDM' }), '我在盯：\n· SimDM');
  const text = formatStewardBrief({
    orders: [{ id: 'abcd1234', workspace: 'SimDM', roundsDone: 1, roundsTotal: 5, status: 'active' }],
    decisions: [{ question: '实机连续失败，要重试吗？' }],
    runs: [{ workspace: 'SimDM', round: 1, status: 'done', result: '测试通过' }],
  });
  assert.match(text, /SimDM｜第 1\/5 轮｜盯着/);
  assert.match(text, /实机连续失败/);
  assert.match(text, /测试通过/);
});

test('handler creates an order through the bridge', async () => {
  const calls = [];
  const responses = [];
  const bridge = async (method, path, actor, body) => {
    calls.push({ method, path, actor, body });
    return {
      code: 200,
      body: {
        order: {
          id: 'abcd1234', workspace: 'SimDM', task: '跑一场实机', roundsTotal: 5, idleMinutes: 15,
        },
      },
    };
  };
  await handleStewardAction(
    { operation: 'order', workspace: 'SimDM', task: '跑一场实机', rounds: 5 },
    { bridge, actor: { scope: 'c2c', sender: 'owner' }, reply: value => responses.push(value) },
  );
  assert.equal(calls[0].path, '/steward/orders');
  assert.equal(calls[0].body.rounds, 5);
  assert.match(responses[0], /接下了/);
  assert.match(responses[0], /abcd1234/);
});

test('handler pauses the first live order when no id is given', async () => {
  const calls = [];
  const replies = [];
  const bridge = async (method, path) => {
    calls.push({ method, path });
    if (path === '/steward/orders') return { code: 200, body: { orders: [{ id: 'abcd1234', workspace: 'SimDM', status: 'active' }] } };
    return { code: 200, body: { order: { id: 'abcd1234', workspace: 'SimDM', status: 'paused' } } };
  };
  await handleStewardAction(
    { operation: 'pause' },
    { bridge, actor: { scope: 'c2c', sender: 'owner' }, reply: value => replies.push(value) },
  );
  assert.deepEqual(calls.map(call => call.path), ['/steward/orders', '/steward/orders/abcd1234/pause']);
  assert.match(replies[0], /先停下了/);
});

test('handler reports friendly workspace errors', async () => {
  const replies = [];
  const bridge = async () => ({ code: 400, body: { error: 'workspace-ambiguous', names: ['SimDM', 'SimDM-2'] } });
  await handleStewardAction(
    { operation: 'order', workspace: 'SimDM', task: '跑一场' },
    { bridge, actor: { scope: 'c2c', sender: 'owner' }, reply: value => replies.push(value) },
  );
  assert.match(replies[0], /匹配到几个工作区/);
  assert.match(replies[0], /SimDM-2/);
});

test('classifier only accepts complete order JSON', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: '{"action":"order","workspace":"SimDM","task":"跑一场实机","rounds":5,"idleMinutes":15}' };
    },
  };
  const action = await classifyStewardIntent({}, llm, '帮我盯着 SIMDM 工作区，闲下来跑五场实机', { provider: 'p', model: 'm' });
  assert.deepEqual(action, { operation: 'order', workspace: 'SimDM', task: '跑一场实机', rounds: 5, idleMinutes: 15 });
});

test('classifier gives up on ordinary chat', async () => {
  const action = await classifyStewardIntent({}, { async *stream() { yield { type: 'text-delta', text: '{"action":"none"}' }; } }, '今天吃什么', { provider: 'p', model: 'm' });
  assert.equal(action, undefined);
});
