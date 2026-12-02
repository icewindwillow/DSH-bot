import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyOwnerWorkIntent, delegationFromText, hasConcreteTarget, looksLikeOwnerWork, looksLikeToolTask, taskKindOf,
} from '../plugins/owner-dsh/qq-work.mjs';
import { injectTaskResult } from '../plugins/owner-dsh/qq.js';
import { workspaceHintFromText, workspacePathInText } from '../plugins/owner-dsh/index.js';

test('owner work detection does not hijack ordinary chat', () => {
  assert.equal(looksLikeOwnerWork('帮我把 SIMDM 工作区里的测试跑一遍'), true);
  assert.equal(looksLikeOwnerWork('在 QQ 机器人工作区 把未提交的改动提交并推送'), true);
  assert.equal(looksLikeOwnerWork('今天天气不错'), false);
  assert.equal(looksLikeOwnerWork('你在干嘛'), false);
  assert.equal(looksLikeOwnerWork('怎么做红烧肉'), false);
});

test('tool task detection covers research and media, not just repo work', () => {
  assert.equal(looksLikeToolTask('帮我把 SIMDM 工作区里的测试跑一遍'), true);
  assert.equal(looksLikeToolTask('帮我查一下明天深圳的天气'), true);
  assert.equal(looksLikeToolTask('帮我搜一下最近的 AI 新闻'), true);
  assert.equal(looksLikeToolTask('帮我做一张海报'), true);
  assert.equal(looksLikeToolTask('帮我看看这个链接讲了什么'), true);
  assert.equal(looksLikeToolTask('帮我把这张图做成表情包'), true);
});

test('pure chat, memory questions and image reading stay in the chat session', () => {
  assert.equal(looksLikeToolTask('今天天气不错'), false);
  assert.equal(looksLikeToolTask('你在干嘛'), false);
  assert.equal(looksLikeToolTask('帮我解释一下这段代码'), false);
  assert.equal(looksLikeToolTask('这段代码是干嘛的'), false);
  assert.equal(looksLikeToolTask('看看这张图'), false);
  assert.equal(looksLikeToolTask('你还记得我吗'), false);
  assert.equal(looksLikeToolTask('帮我查一下你记得我什么'), false);
  assert.equal(looksLikeToolTask('好的'), false);
  assert.equal(looksLikeToolTask('继续'), false);
  assert.equal(looksLikeToolTask('做吧'), false);
});

test('a diagnostic question stays chat even when it mentions a workspace', () => {
  assert.equal(looksLikeToolTask('帮我看下 SIMDM 工作区为什么是只读的'), false);
  assert.equal(delegationFromText('帮我看下 SIMDM 工作区为什么是只读的'), undefined);
});

test('task kind separates repo, research and media tasks', () => {
  assert.equal(taskKindOf('帮我把首页的按钮颜色改成蓝色'), 'repo');
  assert.equal(taskKindOf('帮我查一下明天深圳的天气'), 'research');
  assert.equal(taskKindOf('帮我做一张海报'), 'media');
});

test('classifier turns a write request into a DSH task', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: '{"isTask":true,"workspace":"SimDM","task":"把登录流程改成支持游客模式，并跑回归测试"}' };
    },
  };
  const action = await classifyOwnerWorkIntent({}, llm, '你帮我把 SIMDM 的登录流程改成支持游客，再跑一下回归', { provider: 'p', model: 'm' });
  assert.deepEqual(action, { isTask: true, workspace: 'SimDM', task: '把登录流程改成支持游客模式，并跑回归测试' });
});

test('classifier refuses chat and explanations', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: '{"isTask":false}' };
    },
  };
  assert.equal(await classifyOwnerWorkIntent({}, llm, '帮我解释一下这段代码是做什么的', { provider: 'p', model: 'm' }), undefined);
});

test('classifier is not asked to judge phrases that are clearly chat', async () => {
  let called = 0;
  const llm = {
    async *stream() {
      called += 1;
      yield { type: 'text-delta', text: '{"isTask":true}' };
    },
  };
  assert.equal(await classifyOwnerWorkIntent({}, llm, '今天天气不错', { provider: 'p', model: 'm' }), undefined);
  assert.equal(called, 0);
});

test('a task without a workspace is still returned so the caller can ask', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: '{"isTask":true,"task":"把首页的按钮颜色改成蓝色"}' };
    },
  };
  const action = await classifyOwnerWorkIntent({}, llm, '帮我把首页的按钮颜色改成蓝色', { provider: 'p', model: 'm' });
  assert.deepEqual(action, { isTask: true, task: '把首页的按钮颜色改成蓝色' });
});

test('deterministic fallback delegates even when the classifier is unavailable', () => {
  assert.deepEqual(
    delegationFromText('小易，帮我把 SIMDM 工作区的测试跑一遍'),
    { isTask: true, task: '小易，帮我把 SIMDM 工作区的测试跑一遍', workspace: 'SIMDM', kind: 'repo' },
  );
  assert.deepEqual(
    delegationFromText('把 QQ 机器人 工作区的改动提交并推送'),
    { isTask: true, task: '把 QQ 机器人 工作区的改动提交并推送', workspace: 'QQ 机器人', kind: 'repo' },
  );
  assert.deepEqual(
    delegationFromText('帮我把首页的按钮颜色改成蓝色'),
    { isTask: true, task: '帮我把首页的按钮颜色改成蓝色', kind: 'repo' },
  );
  assert.equal(delegationFromText('今天天气不错'), undefined);
});

test('research and media tasks are delegated without naming a workspace', () => {
  assert.deepEqual(
    delegationFromText('帮我查一下明天深圳的天气'),
    { isTask: true, task: '帮我查一下明天深圳的天气', kind: 'research' },
  );
  assert.deepEqual(
    delegationFromText('帮我做一张海报'),
    { isTask: true, task: '帮我做一张海报', kind: 'media' },
  );
});

test('task results are injected as a replacement-friendly developer message', async () => {
  const appended = [];
  const messages = [];
  const session = {
    append(type, payload) {
      appended.push({ type, payload });
      messages.push(payload);
    },
    deriveMessages: () => messages,
  };
  const manager = {
    sessionKey: (scope, peerId) => `k:${scope}:${peerId}`,
    sessions: new Map([['k:c2c:owner', { agent: { session } }]]),
  };
  const job = { id: 'a'.repeat(24), status: 'done', workspaceTitle: 'RolePlay' };
  assert.equal(await injectTaskResult({ job, text: '测试已通过', peerId: 'owner', manager }), true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, 'user/message');
  assert.equal(appended[0].payload.source.kind, 'qqbot:task-result');
  assert.equal(appended[0].payload.source.jobId, job.id);
  assert.match(appended[0].payload.content[0].text, /测试已通过/u);
  // 同一条任务重复回传时不重复注入。
  assert.equal(await injectTaskResult({ job, text: '测试已通过', peerId: 'owner', manager }), true);
  assert.equal(appended.length, 1);
});

test('injection restores an idle session before appending', async () => {
  const appended = [];
  const manager = {
    sessionKey: () => 'k',
    sessions: new Map(),
    async getOrCreate(scope, peerId) {
      assert.equal(scope, 'c2c');
      assert.equal(peerId, 'owner');
      return { agent: { session: { append: (...args) => appended.push(args), deriveMessages: () => [] } } };
    },
  };
  assert.equal(await injectTaskResult({ job: { id: 'b'.repeat(24), status: 'done' }, text: '好了', peerId: 'owner', manager }), true);
  assert.equal(appended.length, 1);
});

test('injection fails quietly without a manager or a session', async () => {
  assert.equal(await injectTaskResult({ job: { id: 'c'.repeat(24) }, text: 'x', peerId: 'owner', manager: undefined }), false);
  assert.equal(await injectTaskResult({ job: { id: 'c'.repeat(24) }, text: 'x', peerId: 'owner', manager: { sessionKey: () => 'k', sessions: new Map() } }), false);
});

test('path, script and command requests are delegated even without a workspace word', () => {
  assert.equal(looksLikeToolTask('跑一下 ~/Downloads/QQ/qqbot-section-hash/apply.sh 然后把输出贴给我'), true);
  assert.equal(looksLikeToolTask('帮我跑一下 apply.sh'), true);
  assert.equal(looksLikeToolTask('在 /Users/icewind/开发/QQ 机器人 里跑 node patch-qqbot.mjs --check'), true);
  const scripted = delegationFromText('跑一下 ~/Downloads/QQ/qqbot-section-hash/apply.sh 然后把输出贴给我');
  assert.equal(scripted?.isTask, true);
  assert.equal(scripted?.workspace, undefined);
  assert.equal(hasConcreteTarget('跑一下 ~/Downloads/QQ/qqbot-section-hash/apply.sh'), true);
  assert.equal(hasConcreteTarget('今天天气不错'), false);
});

test('a project name counts as naming the workspace', () => {
  assert.equal(delegationFromText('在机器人项目里新建一个任务，让机器人能更好地识别昵称')?.workspace, '机器人');
  assert.equal(delegationFromText('在 QQ 机器人项目里跑一下 node patch-qqbot.mjs --check')?.workspace, 'QQ 机器人');
  assert.equal(delegationFromText('帮我把 RolePlay 仓库的测试跑一遍')?.workspace, 'RolePlay');
  assert.equal(delegationFromText('帮我看看这个项目的测试为什么挂了')?.workspace, undefined);
});

test('a project name or an in-workspace path points at the right workspace', () => {
  assert.equal(workspaceHintFromText('在 QQ 机器人项目里跑测试'), 'QQ 机器人');
  assert.equal(workspaceHintFromText('帮我看看这个项目的测试为什么挂了'), undefined);
  assert.equal(workspaceHintFromText('今天天气不错'), undefined);
  const items = [
    { title: 'QQ 机器人', path: '/Users/icewind/开发/QQ 机器人' },
    { title: 'QQ', path: '/Users/icewind/开发/QQ' },
  ];
  assert.equal(
    workspacePathInText(items, '在 /Users/icewind/开发/QQ 机器人/README.md 里改一下标题')?.title,
    'QQ 机器人',
  );
  assert.equal(workspacePathInText(items, '帮我看看这个项目的测试为什么挂了'), undefined);
});
