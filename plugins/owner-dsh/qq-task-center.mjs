/**
 * QQ 单聊里的「任务中心」入口。
 *
 * 三个动作：
 * - 任务总览：把所有工作区正在跑/刚完成的任务排成一份带进度条的清单；
 * - 任务详情：看某一个任务的进度、当前动作和最近结果；
 * - 继续推进：把「继续」或主人的具体要求发回任务原来的会话。
 *
 * 真正的扫描、进度和通知在桌面 DSH 进程的 task-center.mjs 里，QQ 侧只做入口和投递。
 */

const overviewPatterns = [
  /^\/tasks?(?:\s+(?:overview|status|list|总览|状态|列表))?$/iu,
  /(?:任务|工作区).{0,10}(?:总览|全景|一览|汇总|列表)/u,
  /(?:所有|全部|各个|每个|这些).{0,6}(?:任务|工作区).{0,10}(?:怎么样|如何|进度|状态|情况|在跑|完成)/u,
  /(?:看看|看一下|查一下|瞧瞧|报一下|汇报).{0,14}(?:任务|工作区).{0,12}(?:怎么样|如何|进度|状态|情况|在跑|完成)/u,
  /现在.{0,8}(?:所有|各个|每个)?(?:工作区|任务).{0,8}(?:怎么样|如何|进度|状态|在跑|什么)/u,
  /现在.{0,10}(?:在跑|在做|有什么).{0,8}(?:任务|工作)/u,
  /(?:任务|工作区).{0,8}(?:都|还).{0,6}(?:在跑|推进|做|怎么样|什么情况)/u,
  /^(?:所有|全部)?(?:任务|工作区)(?:进度|状态)$/u,
];

const continueExact = /^(?:任务)?(?:继续推进|继续做|继续跑|接着推进|接着做|继续任务|任务继续|接着干)$/u;

function parseTarget(value) {
  const target = String(value ?? '').trim().replace(/^[#号\s]+/u, '');
  return target.length <= 60 ? target : undefined;
}

/**
 * 只接管明确在说「任务区」的句子；普通聊天和「任务怎么样了」（指刚派出去的那条）
 * 仍走原来的任务对话。
 */
export function parseTaskCenter(input) {
  const text = String(input ?? '').trim();
  if (!text) return undefined;

  const detail = /^(?:任务详情|任务状态|任务情况|查看任务|看任务)\s*#?([a-f0-9]{8})$/u.exec(text);
  if (detail) return { operation: 'detail', target: detail[1] };

  for (const pattern of overviewPatterns) {
    if (pattern.test(text)) return { operation: 'overview' };
  }

  const idContinue = /^(?:继续|接着|推进|续跑)(?:推进|做|跑|下去)?\s*(?:任务\s*)?#([a-f0-9]{8})$/u.exec(text)
    ?? /^(?:任务\s*)?#([a-f0-9]{8})\s*(?:继续|接着|推进)/u.exec(text);
  if (idContinue) return { operation: 'continue', target: idContinue[1] };

  const withText = /^(?:继续|接着|推进)\s*#([a-f0-9]{8})\s*[，,：:]\s*([\s\S]+)$/u.exec(text);
  if (withText) return { operation: 'continue', target: withText[1], text: withText[2].trim() };

  if (continueExact.test(text)) return { operation: 'continue' };

  if (/^(?:让|叫|请)\s*(?:刚才(?:那个)?|上一个|那个|这个|当前)?\s*任务\s*(?:继续|接着|推进|做下去)/u.test(text)) {
    return { operation: 'continue' };
  }
  const lead = /^(?:让|叫|请|把|将)\s*[「“"'《【]?([^，,。；;：:」”"'》】]{1,40}?)[」”"'》】]?\s*(?:的)?\s*任务\s*(?:继续|接着|推进|做下去)/u.exec(text);
  if (lead?.[1] && !/^(?:刚才(?:那个)?|上一个|那个|这个|当前|我|你)$/u.test(lead[1].trim())) {
    return { operation: 'continue', target: parseTarget(lead[1]) };
  }
  const workspaceContinue = /^(?:继续|接着|推进|续跑)(?:推进|做|跑|下去)?\s+(?:任务\s*)?(.+?)(?:\s*的)?\s*(?:任务)?$/u.exec(text);
  if (workspaceContinue?.[1]) {
    const target = parseTarget(workspaceContinue[1]);
    if (target && !/^(?:任务|推进|进度)$/u.test(target)) return { operation: 'continue', target };
  }
  const taskFirst = /^([^，,。；;：:]{1,40}?)\s*(?:的)?\s*任务\s*(?:继续|接着|推进|做下去)/u.exec(text);
  if (taskFirst?.[1] && !/^(?:刚才(?:那个)?|上一个|那个|这个|当前|任务)$/u.test(taskFirst[1].trim())) {
    return { operation: 'continue', target: parseTarget(taskFirst[1]) };
  }
  return undefined;
}

const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function clock(ms) {
  if (!Number.isFinite(Number(ms))) return '';
  return clockFormat.format(new Date(Number(ms)));
}

function shorten(value, limit) {
  const chars = [...String(value ?? '').replace(/\s+/gu, ' ').trim()];
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : chars.join('');
}

export function progressBar(value, cells = 10) {
  if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return '';
  const filled = Math.max(0, Math.min(cells, Math.round(Number(value) * cells)));
  return `${'▓'.repeat(filled)}${'░'.repeat(cells - filled)}`;
}

function progressLabel(task) {
  if (task.progress === null || task.progress === undefined || task.progress === '') return '';
  if (task.state === 'done' || Number(task.progress) >= 1) return '100%';
  if (!Number.isFinite(Number(task.progress))) return '';
  return `${Math.round(Number(task.progress) * 100)}%`;
}

function glyphOf(task) {
  if (task.running) return '▶';
  if (task.state === 'done') return '✓';
  if (task.state === 'blocked') return '!';
  if (task.state === 'paused') return '⏸';
  return '○';
}

function taskLine(task) {
  const bar = progressBar(task.progress);
  const percent = progressLabel(task);
  const head = `${glyphOf(task)} ${shorten(task.title || '未命名任务', 42)}`;
  return bar ? `${head}  ${bar} ${percent}` : head;
}

function taskMeta(task) {
  const bits = [];
  if (task.detail) bits.push(shorten(task.detail, 60));
  if (!task.running && task.completedAt) bits.push(`${clock(task.completedAt)} 完成`);
  else if (task.running && task.progressText) bits.push(task.progressText);
  else if (task.progressText) bits.push(task.progressText);
  if (!task.detail && !task.progressText) {
    bits.push(task.state === 'blocked' ? '卡住' : task.state === 'done' ? '已完成' : task.running ? '进行中' : '等待继续');
  }
  bits.push(`编号 ${task.id}`);
  return bits.filter(Boolean).join(' · ');
}

export function formatTaskOverview(body) {
  const workspaces = Array.isArray(body?.workspaces) ? body.workspaces : [];
  const totals = body?.totals ?? {};
  if (!workspaces.length) {
    return '现在所有工作区都没有在跑的任务，也没有最近完成的记录。\n等我这边有任务开工，会主动私聊你。';
  }
  const running = Number(totals.running ?? 0);
  const lines = [
    `任务总览 · ${Number(totals.workspaces ?? workspaces.length)} 个工作区 / ${Number(totals.tasks ?? 0)} 个任务（${running ? `${running} 个在跑` : '当前没有在跑的'}）`,
    '',
  ];
  for (const workspace of workspaces.slice(0, 5)) {
    lines.push(`▸ ${shorten(workspace.title || '未命名工作区', 30)}`);
    const tasks = Array.isArray(workspace.tasks) ? workspace.tasks : [];
    for (const task of tasks.slice(0, 4)) {
      lines.push(`  ${taskLine(task)}`);
      lines.push(`     ${taskMeta(task)}`);
    }
    const more = Number(workspace.more ?? 0) + Math.max(0, tasks.length - 4);
    if (more > 0) lines.push(`   …还有 ${more} 个任务`);
    lines.push('');
  }
  if (workspaces.length > 5) lines.push(`…还有 ${workspaces.length - 5} 个工作区，先说工作区名也可以。`);
  if (workspaces.some(workspace => (workspace.tasks ?? []).some(task => task.canContinue))) {
    lines.push('回复「继续 编号」或「继续 工作区名」接着推进；「任务详情 编号」看详情。');
  }
  return lines.join('\n').trim();
}

export function formatTaskDetail(task, workspace) {
  if (!task) return '找不到这个任务。回「任务总览」看看编号。';
  const state = task.running ? '进行中' : task.state === 'done' ? '已完成' : task.state === 'blocked' ? '卡住' : '等待继续';
  const lines = [
    `任务：${task.title || '未命名任务'}`,
    `工作区：${workspace?.title ?? task.workspace ?? '未知'}`,
    `状态：${state}${task.progressText ? ` · ${task.progressText}` : ''}`,
  ];
  if (Number.isFinite(Number(task.progress))) lines.push(`进度：${Math.round(Number(task.progress) * 100)}%  ${progressBar(task.progress)}`);
  if (task.detail) lines.push(`当前：${task.detail}`);
  if (task.result) lines.push('', `最近结果：${shorten(task.result, 500)}`);
  lines.push('', `编号：${task.id}${task.canContinue ? `｜回复「继续 ${task.id}」接着推进` : '｜还在跑'}`);
  return lines.join('\n');
}

function failText(body) {
  switch (body?.error) {
    case 'task-running':
      return `「${body?.task?.title ?? '这个任务'}」还在跑，等这一轮结束再继续吧。`;
    case 'workspace-ambiguous':
      return `匹配到几个工作区：${(body.names ?? []).join('、')}。把工作区名字说完整一点。`;
    case 'task-not-found':
      return '找不到这个任务。回「任务总览」看看编号。';
    case 'no-task':
      return '现在没有可以继续的任务。';
    case 'forbidden':
      return '这个操作只有主人可以用。';
    default:
      return body?.message ?? '任务中心暂时没接上，稍后再试。';
  }
}

export async function handleTaskCenter(action, { bridge, actor, reply } = {}) {
  const request = async (method, path, body) => {
    const result = await bridge(method, path, actor, body);
    if (!result || result.code >= 400) throw Object.assign(new Error('bridge'), { body: result?.body });
    return result.body;
  };
  try {
    if (action.operation === 'overview') {
      const body = await request('GET', '/tasks/overview');
      return reply(formatTaskOverview(body));
    }
    if (action.operation === 'detail') {
      const body = await request('GET', '/tasks/overview');
      const workspace = (body.workspaces ?? []).find(item => (item.tasks ?? []).some(task => task.id === action.target));
      const task = (workspace?.tasks ?? []).find(item => item.id === action.target);
      return reply(formatTaskDetail(task, workspace));
    }
    if (action.operation === 'continue') {
      const body = await request('POST', '/tasks/continue', {
        ...(action.target && { target: action.target }),
        ...(action.text && { text: action.text }),
      });
      const task = body.task;
      return reply(`好，我让「${task.workspace} · ${task.title}」接着做了（编号 ${task.id}）。这一轮做完我再告诉你。`);
    }
    return reply('我能做：看任务总览、看任务详情、让某个任务继续。');
  } catch (error) {
    return reply(failText(error.body));
  }
}

/**
 * 把任务中心的待送达通知推回主人私聊。只走主人单聊，不进群。
 */
export function startTaskCenterNotifier({ bot, bridge, loadAccess, logger, intervalMs = 4000 }) {
  const controller = new AbortController();
  const sent = new Set();
  void (async () => {
    while (!controller.signal.aborted) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, intervalMs);
        timer.unref?.();
        controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (controller.signal.aborted) continue;
      try {
        const { owner } = await loadAccess();
        if (!owner) continue;
        const actor = { scope: 'c2c', sender: owner };
        const { body } = await bridge('GET', '/tasks/notifications', actor);
        for (const notice of body.notices ?? []) {
          if (controller.signal.aborted) break;
          if (sent.has(notice.id)) continue;
          const text = `${notice.title}\n${notice.text}`.trim().slice(0, 1800);
          try {
            await bot.sendText({ scope: 'c2c', targetId: owner }, text);
          } catch {
            continue; // 发送失败不 ack，下轮继续
          }
          sent.add(notice.id);
          if (sent.size > 256) sent.delete(sent.values().next().value);
          await bridge('POST', '/tasks/ack', actor, { id: notice.id }).catch(() => {});
        }
      } catch (error) {
        if (!controller.signal.aborted && !['ENOENT', 'ECONNREFUSED', 'ABORT_ERR'].includes(error?.code)) {
          logger?.debug?.('task-center notice delivery will retry');
        }
      }
    }
  })().catch(error => { if (error?.name !== 'AbortError') logger?.warn?.('task-center notifier stopped'); });
  return () => controller.abort();
}
