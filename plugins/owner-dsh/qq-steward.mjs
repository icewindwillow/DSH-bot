/**
 * QQ 单聊里的总管入口。
 *
 * 这里只做两件事：
 * 1. 把主人的自然语言拆成确定性的总管动作（接一条常驻指令、汇报、暂停、拍板）；
 * 2. 把总管产生的通知轮询回主人私聊。
 *
 * 真正的调度在桌面 DSH 进程的 steward.mjs 里，QQ 侧不保存任何工作状态。
 */

const activeStatus = new Set(['active', 'paused']);
const statusLabels = { active: '盯着', paused: '已暂停', done: '已完成', cancelled: '已取消' };
const runLabels = { queued: '排队', running: '运行中', done: '完成', failed: '失败', cancelled: '已取消', blocked: '需要你看一眼' };
const number = value => Number.isFinite(Number(value)) ? Number(value) : undefined;
const stripDecor = text => String(text ?? '').trim()
  .replace(/^[「“"'《【]+|[」”"'》】]+$/gu, '')
  .trim();

function clock(ms) {
  if (!Number.isFinite(Number(ms))) return '';
  return new Date(Number(ms)).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

const chineseDigits = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function parseCount(value) {
  if (/^\d+$/u.test(value)) return Number(value);
  if (value === '十') return 10;
  if (value.length === 2 && value[0] === '十') return 10 + (chineseDigits[value[1]] ?? 0);
  if (value.length === 2 && value[1] === '十') return (chineseDigits[value[0]] ?? 0) * 10;
  return chineseDigits[value];
}

function parseRounds(text) {
  const matches = [...String(text ?? '').matchAll(/(\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:场|次|轮|回)/gu)];
  if (!matches.length) return undefined;
  // 一句话里既有「做一轮检查」又有「跑 3 次」时，取最后一个，那才是总次数。
  const value = parseCount(matches.at(-1)[1]);
  return Number.isFinite(value) ? value : undefined;
}

function parseIdleMinutes(text) {
  const match = /(?:空闲|安静|没活|闲下来|空下来|闲置)\s*(?:了|超过|满)?\s*(\d{1,3})\s*分钟/u.exec(text)
    ?? /(\d{1,3})\s*分钟(?:没|没有|以上|之后|内)/u.exec(text);
  return match ? number(match[1]) : undefined;
}

function parseWorkspace(text) {
  const patterns = [
    /(?:看着|盯着|盯住|监管|托管|看管|帮我看着|帮我盯着)\s*[「“"'《【]?([^，,。；;：:」”"'》】]{1,60}?)[」”"'》】]?\s*(?:的)?\s*工作区/u,
    /(?:看着|盯着|盯住|监管|托管|看管)\s*[「“"'《【]?([^\s，,。；;：:」”"'》】]{1,60})[」”"'》】]?/u,
    /(?:在|给|把|对)\s*[「“"'《【]?([^\s，,。；;：:」”"'》】]{1,60})[」”"'》】]?\s*(?:的)?\s*工作区/u,
    /[「“"'《【]?([^\s，,。；;：:」”"'》】]{1,60})[」”"'》】]?\s*工作区/u,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const name = stripDecor(match[1]).replace(/^(?:小易|帮我|我|的)+/u, '').trim();
      if (name && !/^(?:这个|那个|当前|我的|自己|同一|原|该|所有|全部)$/u.test(name)) return name;
    }
  }
  return undefined;
}

function parseTask(text) {
  // 先找条件触发词，再把它后面的部分当成任务正文；这样不会把「没活了就跑…」吃掉。
  const trigger = /(?:没有工作(?:在进行|在跑|进行|在忙|要做)?|没有工作|没活(?:了|儿)?|空闲|闲下来|空下来|没事干|手上没活|忙完|工作区(?:里)?没(?:有)?(?:人|工作))(?:的时候|时|之后|以后)?/u.exec(text);
  if (trigger) {
    let rest = text.slice(trigger.index + trigger[0].length);
    rest = rest.replace(/^[\s，,。；;：:]*(?:进行|在跑|在忙|要做)?(?:的时候|时|之后|以后)?[\s，,。；;：:]*/u, '');
    const task = stripTaskPrefix(rest);
    if (task) return task;
  }
  const action = /(?:就|再|然后|接着)?(?:安排|执行|开始|给我|帮我|去|跑|做|来)(?:一个|一条|个|些|点)?(?:新)?(?:任务|活|事情)?[：:，,\s]*([\s\S]+)$/u.exec(text);
  if (action?.[1] && /(?:跑|做|执行|测试|检查|审查|修|生成|制作|整理|分析|部署|验证|重跑|提交|推送|看|查)/u.test(action[1])) {
    return stripTaskPrefix(action[1]);
  }
  return undefined;
}

function stripTaskPrefix(text) {
  let value = String(text ?? '').trim();
  for (let round = 0; round < 5; round += 1) {
    const next = value
      .replace(/^(?:就|再|然后|接着|先|当|每)\s*/u, '')
      .replace(/^(?:\d+|[一二两三四五六七八九十]{1,2})\s*分钟(?:后|之后|以后|内|左右)?\s*/u, '')
      .replace(/^(?:给我|帮我|替我)\s*/u, '')
      .replace(/^(?:安排|执行|开始|去)\s*(?:一个|一条|个|些|点)?\s*(?:新)?\s*(?:任务|活|事情)?\s*[：:，,]?\s*/u, '')
      .replace(/^[，,。；;：:\s]+/u, '')
      .trim();
    if (next === value) break;
    value = next;
  }
  return value.replace(/[，,。；;：:\s]+$/u, '').trim();
}

function taskFromOrder(text) {
  const explicit = /(?:任务|内容是|要做的是)[：:]\s*([\s\S]+)$/u.exec(text);
  if (explicit?.[1]) return explicit[1].trim();
  return parseTask(text);
}

/**
 * 确定性解析。只有明确出现「总管/看着/盯着/空闲/没活/常驻/监管」才接管，
 * 避免把普通聊天或普通 DSH 任务误判成常驻监管。
 */
export function parseStewardCommand(input) {
  const text = String(input ?? '').trim();
  if (!text) return undefined;
  const named = /^(?:小易[，,、：:\s]*)?(?:总管|管家)(?:[，,、：:\s]*(.*))?$/u.exec(text);
  if (named) {
    const body = (named[1] ?? '').trim();
    if (!body || /^(?:状态|汇报|报告|在干嘛|怎么样|看看|列表|都有什么|情况)/u.test(body)) return { operation: 'status' };
    const pause = /^(?:暂停|停下|先停|别跑)(?:\s*([a-z0-9]{8}))?/u.exec(body);
    if (pause) return { operation: 'pause', ...(pause[1] && { id: pause[1] }) };
    const resume = /^(?:继续|恢复|接着跑)(?:\s*([a-z0-9]{8}))?/u.exec(body);
    if (resume) return { operation: 'resume', ...(resume[1] && { id: resume[1] }) };
    const cancel = /^(?:取消|停掉|结束|别管了)(?:\s*([a-z0-9]{8}))?/u.exec(body);
    if (cancel) return { operation: 'cancel', ...(cancel[1] && { id: cancel[1] }) };
    const decide = /^(?:重试|再试一次)(?:\s*([a-z0-9]{8}))?/u.exec(body);
    if (decide) return { operation: 'decide', answer: 'retry', ...(decide[1] && { id: decide[1] }) };
    const keep = /^(?:保持暂停|先暂停|等等)(?:\s*([a-z0-9]{8}))?/u.exec(body);
    if (keep) return { operation: 'decide', answer: 'pause', ...(keep[1] && { id: keep[1] }) };
    const drop = /^(?:取消这条|不要了)(?:\s*([a-z0-9]{8}))?/u.exec(body);
    if (drop) return { operation: 'decide', answer: 'cancel', ...(drop[1] && { id: drop[1] }) };
  }
  const slash = /^\/steward(?:\s+([\s\S]+))?$/u.exec(text);
  if (slash) {
    const body = (slash[1] ?? '').trim();
    if (!body || /^(?:status|brief|状态|汇报)$/iu.test(body)) return { operation: 'status' };
    if (/^(?:list|orders|列表)$/iu.test(body)) return { operation: 'list' };
    const control = /^(pause|resume|cancel)\s+([a-z0-9]{8})$/iu.exec(body);
    if (control) return { operation: control[1].toLowerCase(), id: control[2] };
    // /steward order SimDM | 跑一场实机 | 5 | 15
    const order = /^order\s+([^|]+?)\s*\|\s*([\s\S]+?)(?:\s*\|\s*(\d{1,2}))?(?:\s*\|\s*(\d{1,3}))?$/iu.exec(body);
    if (order) {
      return {
        operation: 'order',
        workspace: stripDecor(order[1]),
        task: order[2].trim(),
        rounds: number(order[3]) ?? 1,
        idleMinutes: number(order[4]),
      };
    }
    return { operation: 'status' };
  }
  const signal = /(?:总管|管家|看着|盯着|盯住|监管|托管|常驻|空闲|闲下来|空下来|没活|没有工作|手上没活|忙完)/u;
  if (!signal.test(text)) return undefined;
  if (/(?:状态|汇报|报告|怎么样|在干嘛|看看|列表|情况|进度)/u.test(text)
    && !/(?:没活|空闲|闲下来|空下来|没有工作|忙完)/u.test(text)) {
    return { operation: /列表|都有什么/iu.test(text) ? 'list' : 'status' };
  }
  const workspace = parseWorkspace(text);
  const task = taskFromOrder(text);
  if (workspace && task) {
    return {
      operation: 'order',
      workspace,
      task,
      rounds: parseRounds(text) ?? 1,
      ...(parseIdleMinutes(text) && { idleMinutes: parseIdleMinutes(text) }),
    };
  }
  if (/(?:看着|盯着|盯着.*工作区|监管|常驻|空闲|没活)/u.test(text) && workspace && !task) {
    return { operation: 'need-task', workspace };
  }
  return undefined;
}

export function looksLikeSteward(input) {
  return /(?:总管|管家|看着|盯着|盯住|监管|托管|常驻|空闲|闲下来|空下来|没活|没有工作|手上没活|忙完)/u.test(String(input ?? ''));
}

/**
 * 模型兜底：只在明确提到总管信号、且确定性解析失败时调用。
 * 输出严格 JSON，任何一项不对就放弃，不猜。
 */
export async function classifyStewardIntent(ctx, llm, input, selectionOverride) {
  let service = llm;
  try { service ??= ctx?.get?.('llm'); } catch { /* use injected service */ }
  if (!service?.stream || !looksLikeSteward(input)) return undefined;
  const selection = selectionOverride ?? (() => {
    try { return ctx?.get?.('agentDefaultModel')?.currentSelection?.(); } catch { return undefined; }
  })();
  if (!selection) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  let raw = '';
  try {
    for await (const chunk of service.stream({
      ...selection, reasoningEffort: 'low', maxTokens: 320,
      system: [
        '判断主人这句话是不是在管理「DSH 总管」的常驻监管任务。只输出 JSON，不要解释。',
        '字段固定为 action、workspace、task、rounds、idleMinutes。',
        'action 只能是 order、status、list、pause、resume、cancel、none。',
        '只有明确要求盯着某个工作区、没活时自动安排任务，才是 order；task 写每一轮要做什么，不要带“盯着工作区”这层壳。',
        '“跑 5 场”写到 rounds=5，task 保留具体做什么；没说次数 rounds=1。',
        '普通聊天、普通一次性任务、询问功能、抱怨都输出 action=none。',
        '不确定工作区就省略 workspace；不确定就不要编造。',
      ].join(''),
      messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
      signal: controller.signal,
    })) if (chunk?.type === 'text-delta') raw += chunk.text ?? '';
  } catch { return undefined; }
  finally { clearTimeout(timer); }
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const value = JSON.parse(match[0]);
    if (value.action === 'none' || !value.action) return undefined;
    if (value.action === 'order') {
      const workspace = typeof value.workspace === 'string' ? stripDecor(value.workspace) : '';
      const task = typeof value.task === 'string' ? value.task.trim() : '';
      if (!workspace || !task) return undefined;
      return {
        operation: 'order', workspace, task,
        rounds: number(value.rounds) ?? 1,
        idleMinutes: number(value.idleMinutes),
      };
    }
    if (['status', 'list', 'pause', 'resume', 'cancel'].includes(value.action)) {
      return { operation: value.action, ...(typeof value.id === 'string' && /^[a-z0-9]{8}$/u.test(value.id) ? { id: value.id } : {}) };
    }
    return undefined;
  } catch { return undefined; }
}

function formatOrder(order) {
  const state = statusLabels[order.status] ?? order.status;
  return `${order.workspace}｜第 ${order.roundsDone}/${order.roundsTotal} 轮｜${state}${order.id ? `｜编号 ${order.id}` : ''}`;
}

export function formatStewardBrief(body) {
  if (body?.brief) return String(body.brief);
  const lines = [];
  const orders = Array.isArray(body?.orders) ? body.orders : [];
  const decisions = Array.isArray(body?.decisions) ? body.decisions : [];
  const runs = Array.isArray(body?.runs) ? body.runs : [];
  const live = orders.filter(order => activeStatus.has(order.status));
  if (!live.length) lines.push('现在没有常驻监管。');
  else {
    lines.push('我在盯：');
    for (const order of live) lines.push(`· ${formatOrder(order)}`);
  }
  if (decisions.length) {
    lines.push('', '等你拍板：');
    for (const decision of decisions.slice(0, 3)) lines.push(`· ${decision.question}`);
  }
  if (runs.length) {
    lines.push('', '最近：');
    for (const run of runs.slice(0, 3)) {
      const state = runLabels[run.status] ?? run.status;
      lines.push(`· ${clock(run.started)} ${run.workspace ?? ''} 第 ${run.round} 轮 ${state}${run.result ? `：${String(run.result).replace(/\s+/gu, ' ').slice(0, 120)}` : run.error ? `：${String(run.error).slice(0, 120)}` : ''}`);
    }
  }
  return lines.join('\n');
}

function failText(body) {
  switch (body?.error) {
    case 'workspace-missing': return `找不到工作区${body?.message ? `：${body.message}` : ''}。先用 DSH 打开它，或者把名字说完整一点。`;
    case 'workspace-ambiguous': return `匹配到几个工作区：${(body.names ?? []).join('、')}。用完整名字再说一次。`;
    case 'bad-workspace': return body.message ?? '要告诉我盯哪个工作区。';
    case 'bad-task': return body.message ?? '要告诉我空闲时做什么。';
    case 'order-limit': return body.message ?? '常驻指令太多了，先停掉一条。';
    case 'not-found': return body.message ?? '找不到这条常驻指令。';
    case 'bad-answer': return body.message ?? '这个回复我处理不了。';
    case 'forbidden': return '这个操作只有主人可以用。';
    default: return body?.message ?? '总管暂时没接上，稍后再试。';
  }
}

function shortId(id) {
  return /^[a-z0-9]{8}$/u.test(id ?? '') ? id : undefined;
}

export async function handleStewardAction(action, { bridge, actor, reply, render } = {}) {
  const request = async (method, path, body) => {
    const result = await bridge(method, path, actor, body);
    if (!result || result.code >= 400) throw Object.assign(new Error('bridge'), { body: result?.body });
    return result.body;
  };
  const speak = async text => {
    if (typeof render === 'function') {
      try {
        const value = await render(text);
        if (typeof value === 'string' && value.trim()) return reply(value);
      } catch { /* 人格渲染失败时回退 */ }
    }
    return reply(text);
  };
  try {
    if (action.operation === 'order') {
      const body = await request('POST', '/steward/orders', {
        workspace: action.workspace,
        task: action.task,
        rounds: action.rounds ?? 1,
        ...(action.idleMinutes && { idleMinutes: action.idleMinutes }),
      });
      const order = body.order;
      return speak(`接下了。我会盯着「${order.workspace}」：没有工作在跑、安静 ${order.idleMinutes} 分钟后，就开「${order.task.replace(/\s+/gu, ' ').slice(0, 100)}」，一共 ${order.roundsTotal} 轮。编号 ${order.id}。`);
    }
    if (action.operation === 'need-task') {
      return reply(`好，我盯着「${action.workspace}」。空闲时要做哪一件事？比如「闲下来就跑 5 场实机」，把具体动作告诉我。`);
    }
    if (action.operation === 'status' || action.operation === 'list') {
      const body = await request('GET', '/steward/status');
      const text = formatStewardBrief(body);
      return speak(text);
    }
    if (action.operation === 'pause' || action.operation === 'resume' || action.operation === 'cancel') {
      let id = shortId(action.id);
      if (!id) {
        const body = await request('GET', '/steward/orders');
        const live = (body.orders ?? []).filter(order => activeStatus.has(order.status));
        id = live[0]?.id;
        if (!id) return reply('现在没有可以操作的常驻指令。');
      }
      const body = await request('POST', `/steward/orders/${id}/${action.operation}`);
      return reply(`${action.operation === 'pause' ? '先停下' : action.operation === 'resume' ? '继续盯着' : '取消'}了「${body.order.workspace}」。`);
    }
    if (action.operation === 'decide') {
      const status = await request('GET', '/steward/status');
      const decisions = status.decisions ?? [];
      let decision = shortId(action.id) ? decisions.find(item => item.id === action.id) : decisions[0];
      if (!decision) return reply('现在没有等我拍板的事。');
      await request('POST', '/steward/decide', { id: decision.id, answer: action.answer });
      const label = { retry: '重试', pause: '保持暂停', cancel: '取消' }[action.answer] ?? action.answer;
      return reply(`好，按「${label}」处理了。`);
    }
    return reply('我能做：盯着某个工作区、空闲自动排任务、汇报进度、暂停/继续/取消。');
  } catch (error) {
    return reply(failText(error.body));
  }
}

/**
 * 把总管的待送达通知推回主人私聊。只在主人私聊里发，不进群。
 */
export function startStewardNotifier({ bot, bridge, loadAccess, logger, intervalMs = 5000 }) {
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
        const { body } = await bridge('GET', '/steward/notifications', actor);
        for (const notice of body.notices ?? []) {
          if (controller.signal.aborted) break;
          if (sent.has(notice.id)) continue;
          const prefix = notice.kind === 'decision' ? '' : `总管｜`;
          const text = `${prefix}${notice.title}\n${notice.text}`.trim();
          try {
            await bot.sendText({ scope: 'c2c', targetId: owner }, text);
          } catch {
            continue; // 发送失败不 ack，下轮继续
          }
          sent.add(notice.id);
          if (sent.size > 256) sent.delete(sent.values().next().value);
          await bridge('POST', '/steward/ack', actor, { id: notice.id }).catch(() => {});
        }
      } catch (error) {
        if (!controller.signal.aborted && !['ENOENT', 'ECONNREFUSED', 'ABORT_ERR'].includes(error?.code)) {
          logger?.debug?.('steward notice delivery will retry');
        }
      }
    }
  })().catch(error => { if (error?.name !== 'AbortError') logger?.warn?.('steward notifier stopped'); });
  return () => controller.abort();
}
