import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { identityHeaders } from '../plugins/owner-dsh/access.mjs';
import { apply } from '../plugins/owner-dsh/index.js';

const owner = 'owner-openid';

function call(socket, method, path, body, actor = { scope: 'c2c', sender: owner }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      socketPath: socket,
      path,
      method,
      headers: {
        ...identityHeaders(actor),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch { parsed = undefined; }
      resolve({ code: res.statusCode, body: parsed });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('steward HTTP routes are owner-only and round-trip orders', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'owner-steward-bridge-'));
  const socket = join(root, 'test.sock');
  const context = new EventEmitter();
  const workspace = { workspaceId: 'simdm', title: 'SimDM', path: root, sessionIds: [] };
  const sessions = {
    async list() { return { items: [] }; },
    async create() { return { sessionId: 'session-1' }; },
    async rename() {},
    observeEvent() { return { async *[Symbol.asyncIterator]() { yield { type: 'ready' }; } }; },
    async prompt() {},
  };
  context.get = name => ({
    sessionController: sessions,
    workspaceController: {
      follow: () => (async function* () { yield { type: 'baseline', value: { items: [workspace], archivedSessionIds: [] } }; })(),
      create: async () => ({ workspace: { workspaceId: 'simdm' } }),
    },
    tools: { guard: () => () => {}, register: () => () => {} },
    agents: { get: () => undefined },
    llm: undefined,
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

  const member = { scope: 'c2c', sender: 'member' };
  assert.equal((await call(socket, 'GET', '/steward/status', undefined, member)).code, 403);

  const created = await call(socket, 'POST', '/steward/orders', {
    workspace: 'SimDM', task: '跑一场实机', rounds: 2, idleMinutes: 5,
  });
  assert.equal(created.code, 200);
  assert.equal(created.body.order.workspace, 'SimDM');
  assert.equal(created.body.order.roundsTotal, 2);
  assert.match(created.body.order.id, /^[a-z0-9]{8}$/);

  const status = await call(socket, 'GET', '/steward/status');
  assert.equal(status.code, 200);
  assert.match(status.body.brief, /SimDM/);
  assert.equal(status.body.orders.length, 1);

  const paused = await call(socket, 'POST', `/steward/orders/${created.body.order.id}/pause`);
  assert.equal(paused.code, 200);
  assert.equal(paused.body.order.status, 'paused');

  const notices = await call(socket, 'GET', '/steward/notifications');
  assert.equal(notices.code, 200);
  assert.ok(notices.body.notices.length >= 1);
  const ack = await call(socket, 'POST', '/steward/ack', { id: notices.body.notices[0].id });
  assert.equal(ack.code, 200);
  const after = await call(socket, 'GET', '/steward/notifications');
  assert.ok(!after.body.notices.some(notice => notice.id === notices.body.notices[0].id));

  const missing = await call(socket, 'POST', '/steward/orders', { workspace: '不存在', task: '跑一场' });
  assert.equal(missing.code, 400);
  assert.equal(missing.body.error, 'workspace-missing');

  // 主人没点名工作区，但任务里写了工作区里的路径：Host 直接认领，不再落到隔离目录。
  const byPath = await call(socket, 'PUT', `/jobs/${'a'.repeat(24)}`, {
    text: `在 ${root}/README.md 里把标题改一下，然后跑一遍测试`, backend: 'dsh',
  });
  assert.equal(byPath.code, 202);
  assert.equal(byPath.body.workspaceTitle, 'SimDM');

  // 既没点名工作区、正文里也没有线索：明确告诉 QQ 侧「缺工作区」，不要静默塞进默认目录。
  const unresolved = await call(socket, 'PUT', `/jobs/${'b'.repeat(24)}`, {
    text: '把登录按钮改成蓝色', workspace: '不存在的项目', backend: 'dsh',
  });
  assert.equal(unresolved.code, 400);
  assert.equal(unresolved.body.error, 'workspace-unresolved');
});

test('QQ private chat routes standing orders to the steward, not a one-off job', { skip: process.platform === 'win32' }, async t => {
  const { createOwnerDshMiddleware } = await import('../plugins/owner-dsh/qq.js');
  const root = await mkdtemp(join(tmpdir(), 'owner-steward-qq-'));
  const socket = join(root, 'test.sock');
  const context = new EventEmitter();
  const workspace = { workspaceId: 'simdm', title: 'SimDM', path: root, sessionIds: [] };
  let creates = 0;
  context.get = name => ({
    sessionController: {
      async list() { return { items: [] }; },
      async create() { creates++; return { sessionId: 'session-1' }; },
      async rename() {},
      observeEvent() { return { async *[Symbol.asyncIterator]() { yield { type: 'ready' }; } }; },
      async prompt() {},
    },
    workspaceController: {
      follow: () => (async function* () { yield { type: 'baseline', value: { items: [workspace], archivedSessionIds: [] } }; })(),
      create: async () => ({ workspace: { workspaceId: 'simdm' } }),
    },
    tools: { guard: () => () => {}, register: () => () => {} },
    agents: { get: () => undefined },
    llm: undefined,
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
  }, { socket, loadAccess: () => ({ owner, members: [] }), pollMs: 10 });
  const message = {
    kind: 'c2c', senderId: owner, messageId: 'm-steward',
    content: '小易，帮我看着 SIMDM 工作区，没活了就跑 5 场实机',
  };
  const target = { scope: 'c2c', targetId: owner, msgId: 'm-steward' };
  await middleware({ message, replyTarget: target }, async () => {});
  assert.equal(creates, 0);
  assert.equal(outgoing.length, 1);
  assert.match(outgoing[0].content, /接下了/);
  assert.match(outgoing[0].content, /5 轮/);
});
