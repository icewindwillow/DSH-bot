import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { apply } from '../plugins/owner-dsh/index.js';
import { identityHeaders } from '../plugins/owner-dsh/access.mjs';
import { createOwnerDshMiddleware } from '../plugins/owner-dsh/qq.js';

const owner = 'owner-openid';

function stream() {
  const values = [];
  const waiters = [];
  let closed = false;
  return {
    push(value) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value, done: false });
      else values.push(value);
    },
    [Symbol.asyncIterator]() {
      let ready = true;
      return {
        async next() {
          if (ready) { ready = false; return { value: { type: 'ready' }, done: false }; }
          if (values.length) return { value: values.shift(), done: false };
          if (closed) return { value: undefined, done: true };
          return new Promise(resolve => waiters.push(resolve));
        },
        async return() { closed = true; return { value: undefined, done: true }; },
      };
    },
  };
}

test('an owner work request without the word DSH is delegated to a task session', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'owner-work-'));
  const socket = join(root, 'test.sock');
  const context = new EventEmitter();
  const workspace = { workspaceId: 'simdm', title: 'SimDM', path: root, sessionIds: [] };
  const streams = new Map();
  const created = [];
  let sequence = 0;
  const sessions = {
    async list() { return { items: [] }; },
    async create(input) {
      const sessionId = `session-${++sequence}`;
      created.push({ sessionId, ...input });
      return { sessionId };
    },
    async rename() {},
    async state() { return { cursor: 0 }; },
    async events() {
      return {
        cursor: 7,
        records: [{
          type: 'event',
          event: {
            type: 'assistant/message', seq: 7, time: Date.now(),
            data: { message: { content: [{ type: 'text', text: '测试完成。' }] } },
          },
        }],
      };
    },
    observeEvent({ address }) {
      const value = stream();
      streams.set(address.sessionId, value);
      return value;
    },
    async prompt({ sessionId, requestId }) {
      const value = streams.get(sessionId);
      if (!value) throw new Error('missing stream');
      const turn = 1;
      value.push({ type: 'event', event: { type: 'turn/start', data: { turn } } });
      value.push({ type: 'event', event: { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } } });
      value.push({ type: 'event', event: { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: '测试完成。' }] } } } });
      value.push({ type: 'event', event: { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } } });
    },
  };
  context.get = name => ({
    sessionController: sessions,
    workspaceController: {
      follow: () => (async function* () { yield { type: 'baseline', value: { items: [workspace], archivedSessionIds: [] } }; })(),
      create: async () => ({ workspace: { workspaceId: 'simdm' } }),
    },
    tools: { guard: () => () => {}, register: () => () => {} },
    agents: { get: () => undefined },
    llm: {
      async *stream() {
        yield { type: 'text-delta', text: '{"isTask":true,"workspace":"SimDM","task":"把测试跑一遍"}' };
      },
    },
  })[name];
  context.effect = () => () => {};
  context.provide = () => {};
  t.after(async () => {
    context.emit('dispose');
    await rm(root, { recursive: true, force: true });
  });
  await apply(context, {
    socket, workspace: root, access: { owner, members: [] },
    stewardAutoStart: false, stewardNotifyUrl: 'http://127.0.0.1:9/notify',
  });
  const outgoing = [];
  const middleware = createOwnerDshMiddleware({
    async sendText(target, content) { outgoing.push({ target, content }); },
  }, {
    socket, loadAccess: () => ({ owner, members: [] }), pollMs: 10,
    llm: {
      async *stream() {
        yield { type: 'text-delta', text: '{"isTask":true,"workspace":"SimDM","task":"把测试跑一遍"}' };
      },
    },
    getDefaultSelection: () => ({ provider: 'fake', model: 'fake' }),
  });
  const message = {
    kind: 'c2c', senderId: owner, messageId: 'm-work',
    content: '小易，帮我把 SIMDM 工作区的测试跑一遍',
  };
  await middleware({ message, replyTarget: { scope: 'c2c', targetId: owner, msgId: 'm-work' } }, async () => {});
  for (let attempt = 0; attempt < 100 && outgoing.length < 2; attempt += 1) await delay(10);
  assert.ok(created.length >= 1, 'a task session must be created');
  assert.equal(created[0].workspaceId, 'simdm');
  assert.ok(outgoing.some(item => /接单|开始执行|排队/u.test(item.content)));
  assert.ok(outgoing.length >= 2, 'ack and result must both reach the owner');

  const call = (method, path, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      socketPath: socket, path, method,
      headers: {
        ...identityHeaders({ scope: 'c2c', sender: owner }),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ code: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
    });
    req.on('error', reject);
    req.end(payload);
  });
  const latest = await call('GET', '/jobs/latest');
  assert.equal(latest.code, 200);
  assert.equal(latest.body.job.workspaceTitle, 'SimDM');
  const jobId = latest.body.job.id;
  const say = await call('POST', `/jobs/${jobId}/say`, { text: '再跑一次' });
  assert.equal(say.code, 202);
  assert.equal(say.body.accepted, true);
  const view = await call('GET', `/jobs/${jobId}/latest`);
  assert.equal(view.code, 200);
  assert.match(view.body.latest.assistant, /测试完成/);
});
