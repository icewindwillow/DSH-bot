import assert from 'node:assert/strict';
import test from 'node:test';

import { handleTaskChat, parseTaskChat } from '../plugins/owner-dsh/qq-task-chat.mjs';

test('task chat phrases are recognized', () => {
  assert.deepEqual(parseTaskChat('任务现在怎么样了'), { operation: 'status' });
  assert.deepEqual(parseTaskChat('刚才那个任务到哪了'), { operation: 'status' });
  assert.deepEqual(parseTaskChat('跟任务说：先跑测试再提交'), { operation: 'say', text: '先跑测试再提交' });
  assert.deepEqual(parseTaskChat('让它把日志贴出来'), { operation: 'say', text: '把日志贴出来' });
  assert.deepEqual(parseTaskChat('/task status'), { operation: 'status' });
  assert.deepEqual(parseTaskChat('/task say 继续'), { operation: 'say', text: '继续' });
  assert.equal(parseTaskChat('这个任务怎么做'), undefined);
  assert.equal(parseTaskChat('今天天气不错'), undefined);
});

test('task status reads the latest reply', async () => {
  const replies = [];
  const job = { id: 'a'.repeat(24), status: 'running', workspace: 'SimDM' };
  const bridge = async (method, path) => {
    if (path === '/jobs/latest') return { code: 200, body: { job } };
    if (path === `/jobs/${job.id}/latest`) {
      return { code: 200, body: { job, latest: { assistant: '测试跑完了，3 个通过。', user: '跑测试', seq: 10, at: Date.now() } } };
    }
    return { code: 404, body: { error: 'not-found' } };
  };
  await handleTaskChat({ operation: 'status' }, {
    bridge, actor: { scope: 'c2c', sender: 'owner' }, reply: value => replies.push(value),
  });
  assert.match(replies[0], /测试跑完了/);
  assert.match(replies[0], /SimDM/);
});

test('task say sends the message and waits for a new reply', async () => {
  const replies = [];
  const calls = [];
  const job = { id: 'b'.repeat(24), status: 'running', workspace: 'SimDM' };
  let polls = 0;
  const bridge = async (method, path, actor, body) => {
    calls.push({ method, path, body });
    if (path === '/jobs/latest') return { code: 200, body: { job } };
    if (path === `/jobs/${job.id}/say`) return { code: 202, body: { accepted: true, beforeSeq: 5 } };
    if (path === `/jobs/${job.id}/latest`) {
      polls += 1;
      return { code: 200, body: { job, latest: polls >= 2 ? { assistant: '已经先跑测试了，正在提交。', seq: 12 } : { assistant: '旧的回复', seq: 4 } } };
    }
    return { code: 404, body: {} };
  };
  await handleTaskChat({ operation: 'say', text: '先跑测试再提交' }, {
    bridge, actor: { scope: 'c2c', sender: 'owner' }, reply: value => replies.push(value),
    delay: async () => {},
  });
  assert.equal(calls.find(call => call.path === `/jobs/${job.id}/say`).body.text, '先跑测试再提交');
  assert.match(replies[0], /已经先跑测试了/);
});

test('task chat without a recent job explains how to start one', async () => {
  const replies = [];
  await handleTaskChat({ operation: 'status' }, {
    bridge: async () => ({ code: 200, body: { job: null } }),
    actor: { scope: 'c2c', sender: 'owner' }, reply: value => replies.push(value),
  });
  assert.match(replies[0], /没有刚派出去的任务/);
});
