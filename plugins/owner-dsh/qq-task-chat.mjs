/**
 * 主人跟「已经派出去的 DSH 任务」对话。
 *
 * 小易不写文件；它负责把主人后续的话转给任务会话，再把任务最近一次回复带回来。
 * 任务本身仍由 owner-dsh 的 /jobs 管理，这里只做自然语言入口和轮询。
 */

import { workspaceDisplayName } from './workspace-label.mjs';

const labels = {
  queued: '排队中', running: '运行中', cancelling: '正在取消', cancelled: '已取消',
  done: '已完成', 'no-result': '已结束（没有回传文字）', partial: '一条车道完成',
  mixed: '需要你看一眼', failed: '失败', 'timed-out': '超时',
};

export function parseTaskChat(input) {
  const text = String(input ?? '').trim();
  if (!text) return undefined;
  const slash = /^\/task(?:\s+([\s\S]+))?$/i.exec(text);
  if (slash) {
    const body = (slash[1] ?? '').trim();
    if (!body || /^(?:status|状态|进度|怎么样了)$/i.test(body)) return { operation: 'status' };
    const say = /^say\s+([\s\S]+)$/i.exec(body);
    if (say) return { operation: 'say', text: say[1].trim() };
    return { operation: 'say', text: body };
  }
  const say = /^(?:跟|和|对)?\s*(?:刚才(?:那个|这条)?任务|这个任务|任务|它)\s*(?:说|讲|聊|交代)\s*[：:，,\s]+([\s\S]+)$/u.exec(text)
    ?? /^(?:让|叫)\s*(?:刚才(?:那个|这条)?任务|这个任务|任务|它)\s*([\s\S]+)$/u.exec(text);
  if (say?.[1]?.trim()) return { operation: 'say', text: say[1].trim() };
  if (/^(?:问一下|问问)?\s*(?:刚才(?:那个|这条)?任务|这个任务|任务|它)\s*(?:现在|目前)?\s*(?:怎么样|如何|到哪了|什么情况|进度|状态|在干嘛)/u.test(text)) {
    return { operation: 'status' };
  }
  return undefined;
}

function formatJob(job, latest) {
  const body = latest?.assistant || job?.result || job?.error || '';
  const state = labels[job?.status] ?? job?.status ?? '状态未知';
  const lines = [`任务 ${String(job?.id ?? '').slice(0, 8)} · ${state}`];
  if (job?.workspaceTitle ?? job?.workspace) lines.push(`工作区：${workspaceDisplayName(job.workspaceTitle ?? job.workspace)}`);
  if (body) lines.push('', body);
  else if (job?.status === 'running' || job?.status === 'queued') lines.push('', '任务还在跑，等它回话。');
  return lines.join('\n');
}

export async function handleTaskChat(action, { bridge, actor, reply, delay } = {}) {
  const request = async (method, path, body) => {
    const result = await bridge(method, path, actor, body);
    if (!result || result.code >= 400) throw Object.assign(new Error('bridge'), { body: result?.body });
    return result.body;
  };
  try {
    const latest = await request('GET', '/jobs/latest');
    const job = latest?.job;
    if (!job) {
      return reply('现在没有刚派出去的任务。跟我说话时先告诉我在哪个工作区做什么，我再把活交给 DSH 任务。');
    }
    if (action.operation === 'status') {
      const view = await request('GET', `/jobs/${job.id}/latest`);
      return reply(formatJob(view.job ?? job, view.latest));
    }
    if (action.operation === 'say') {
      if (!action.text) return reply('要跟任务说什么？');
      // 先记下任务当前最后一条回复的 seq；比 POST 返回的游标更可靠。
      const beforeView = await request('GET', `/jobs/${job.id}/latest`).catch(() => undefined);
      const previousSeq = Number(beforeView?.latest?.seq) || 0;
      const sent = await request('POST', `/jobs/${job.id}/say`, { text: action.text });
      if (sent.accepted !== true) return reply('任务还没开始，等它接单后再跟它说话。');
      const before = Math.max(Number(sent.beforeSeq) || 0, previousSeq);
      const wait = typeof delay === 'function' ? delay : ms => new Promise(resolve => setTimeout(resolve, ms));
      for (let attempt = 0; attempt < 45; attempt += 1) {
        await wait(2000);
        const view = await request('GET', `/jobs/${job.id}/latest`).catch(() => undefined);
        if (!view) break;
        const latestReply = view.latest;
        if (latestReply?.assistant && Number(latestReply.seq) > before) {
          return reply(formatJob(view.job ?? job, latestReply));
        }
      }
      return reply(`话已经带给任务 ${job.id.slice(0, 8)} 了，它还在跑；过一会儿再问「任务怎么样了」。`);
    }
    return reply('我能帮你：问「任务怎么样了」，或者说「跟任务说：先跑测试」。');
  } catch (error) {
    if (error?.body?.error === 'not-started') return reply('任务还没开始，等它接单后再跟它说话。');
    return reply('暂时连不上任务，稍后再试。');
  }
}
