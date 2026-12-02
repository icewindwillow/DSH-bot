/**
 * 主人私聊里的「把活交给任务」判定。
 *
 * 小易自己住在 QQ 机器人进程里，它们的对话会话越长越贵。为了让私聊会话
 * 只承担聊天，需要把「动工具才能完成的活」拆出去：
 *
 * - 代码 / 文件 / 命令类（kind=repo）：在指定工作区里执行；
 * - 研究 / 抓取 / 查资料类（kind=research）：默认工作区即可；
 * - 图片 / 视频 / PPT / 文档产出类（kind=media）：默认工作区即可。
 *
 * 识别分两级：`looksLikeToolTask` 先做便宜的确定性预筛，`delegationFromText`
 * 能确定就确定派单；拿不准时再交给 `classifyOwnerWorkIntent` 用一次低推理模型判断。
 * 纯聊天、问概念、只是看图、问记忆/关系一律不接管。
 */

const actionSignal = /(?:改|修改|修|实现|加|添加|删|删除|跑|运行|执行|测试|检查|审查|看一?下|查|优化|重构|提交|推送|部署|生成|制作|做一?[个张份条]|画一?[张幅个]|绘[制画]|修图|抠图|剪辑|排版|整理|分析|写|写入|保存|创建|新建|补|迁移|升级|回滚|排查|定位|复现|录制|截图|导出|转换|做成|合成)/u;
// 兜底委派只认明确的写入/执行动作；「看下/查一下为什么」这类诊断仍交给聊天或模型判断。
const strongAction = /(?:改|修改|修|实现|加|添加|删|删除|跑|运行|执行|测试|优化|重构|提交|推送|部署|生成|制作|做一?[个张份条]|画一?[张幅个]|绘[制画]|修图|抠图|剪辑|排版|整理|写|写入|保存|创建|新建|补|迁移|升级|回滚|录制|截图|导出|转换|做成|合成)/u;
const workSignal = /(?:工作区|项目|仓库|工程|代码|文件|目录|测试|实机|构建|编译|Unity|SimDM)/iu;
// 没点工作区、但明显在说代码的委托，例如「帮我把登录按钮改成蓝色」。
const codeSignal = /(?:代码|函数|方法|接口|组件|页面|按钮|样式|脚本|报错|bug|日志|数据库|配置|依赖|测试|部署|分支|提交|commit|PR|仓库)/iu;
// 要联网/读文件才能回答的查资料请求。
const researchSignal = /(?:查一?下|搜一?下|搜索|查查|搜搜|帮我查|帮我搜|网上|联网|网页|链接|打开这个|读一?下|帮我看|看看这个|看一下这个|最新|新闻|资料|论文|官网|教程|报价|对比|评测|复现|调研)/u;
// 明确产出物的制作类请求。
const mediaSignal = /(?:图片|插画|海报|封面|表情包|视频|动画|PPT|幻灯片|演示文稿|文档|表格|报告|网页|小工具|流程图|字帖|排版)/u;
// 数据/运行记录类：分析日志、统计用量这种也要动工具。
const dataSignal = /(?:日志|用量|token|缓存|命中|数据|报表|统计|记录|聊天记录|消息记录|群聊)/iu;
// 纯闲聊 / 问能力 / 问概念，一律不派单。
const chatSignal = /^(?:怎么|为什么|为啥|能不能|可不可以|会不会|是不是|有没有|什么是|如何|可以吗|行吗|你在干嘛|你是谁|你吃饭了吗|早安|晚安|在吗|抱抱|亲亲|想你了|喜欢你)/u;
// 记忆、关系、情绪这类问答留在聊天里，用她自己的记忆工具更合适。
const personalSignal = /(?:记忆|档案|日记|好感|亲密度|心情|人设|你记得|记得我|你喜欢|我们的|咱俩|印象|群友|黑骑|守秘人)/u;
// 只是看图/截图：一次识图不值得单开任务会话；明确要产出时例外。
const imageLookSignal = /^(?:帮我)?(?:看看|看一?下|瞧瞧|分析)(?:这|那)?(?:张|个|段)?(?:图|图片|截图|照片)/u;
const imageProduceSignal = /(?:制作|生成|修改|编辑|导出|转换|做成|做一|画一|修图|拼图|压缩|放大|抠图|加字|换背景)/u;
const selfSignal = /(?:你自己|你直接|你帮我|帮我把|替我|给我把|你改|你写|你来做|不用 DSH|不要 DSH)/u;
const chatOnly = /(?:你能做什么|你会什么|有什么功能|怎么用|如何使用|是什么意思)/u;

// 具体执行对象：绝对路径、家目录路径、脚本文件、命令行。主人说「跑一下 xxx.sh」
// 时即使没写「工作区/项目」，也说明这是要动工具、要落到某个目录的活。
const pathSignal = /(?:^|[\s，,。；;：:（(「“"'])(?:~|\/)[^\s，,。；;：:」”"')）]{2,}/u;
const scriptSignal = /[\w.-]+\.(?:sh|mjs|cjs|js|ts|py|rb|pl|command|ps1)\b/iu;
const commandSignal = /(?:^|[\s，,。；;：:])(?:node|npm|pnpm|npx|git|sh|bash|zsh|python3?|launchctl|make|cmake|cargo|dotnet|docker|curl|rsync)\s+\S+/iu;
const workspaceSuffix = '(?:工作区|项目|工程|仓库)';
const workspaceStop = /(?:这个|那个|当前|我的|自己|同一|原|该|所有|全部|每个|各个|别的|其他|你的|我们的)/u;

/** 消息里有没有「具体执行对象」：路径、脚本或命令行。 */
export function hasConcreteTarget(input) {
  const text = String(input ?? '');
  return pathSignal.test(text) || scriptSignal.test(text) || commandSignal.test(text);
}

/** 大致判断这条委托该落在哪类任务上：repo / research / media。 */
export function taskKindOf(input) {
  const text = String(input ?? '');
  if (workSignal.test(text) || codeSignal.test(text) || /工作区/u.test(text)) return 'repo';
  if (mediaSignal.test(text)) return 'media';
  return 'research';
}

/**
 * 便宜的确定性预筛：这条消息是不是「要动工具的活」。
 * 只负责排除明显不该派单的聊天，不负责最终派不派。
 */
export function looksLikeToolTask(input) {
  const text = String(input ?? '').trim();
  if (!text || text.length > 3000) return false;
  if (chatSignal.test(text) || chatOnly.test(text)) return false;
  if (imageLookSignal.test(text) && !imageProduceSignal.test(text)) return false;
  if (personalSignal.test(text) && !workSignal.test(text) && !codeSignal.test(text) && !mediaSignal.test(text)) return false;
  // 「工作区为什么是只读的」这类诊断问题先留在聊天里，除非同句明确要求动手改。
  if (/(?:为什么|为啥|怎么回事|是什么原因|怎么会|什么导致)/u.test(text) && !strongAction.test(text)) return false;
  const execution = strongAction.test(text) || actionSignal.test(text);
  const research = researchSignal.test(text);
  if (!execution && !research) return false;
  // 只有动作没有对象的短句（「做吧」「继续」）留在会话里说。
  if (text.length < 8 && !workSignal.test(text) && !codeSignal.test(text) && !mediaSignal.test(text)) return false;
  const topic = workSignal.test(text) || codeSignal.test(text) || mediaSignal.test(text) || dataSignal.test(text);
  return research || topic || selfSignal.test(text) || (execution && hasConcreteTarget(text));
}

/** 兼容旧调用：严格按「工作」判断，不把查资料/媒体制作算进来。 */
export function looksLikeOwnerWork(input) {
  const text = String(input ?? '').trim();
  if (!text || text.length > 3000) return false;
  if (chatSignal.test(text)) return false;
  if (!actionSignal.test(text)) return false;
  if (!workSignal.test(text) && !selfSignal.test(text)) return false;
  if (chatOnly.test(text)) return false;
  return true;
}

/** 从消息里找出主人口头点名的 DSH 工作区。 */
function workspaceOf(text) {
  // 「在 QQ 机器人工作区」「在机器人项目里」「RolePlay 工程」都算点名。
  const patterns = [
    new RegExp(`(?:在|给|把|对|去|到|进|打开|用)\\s*[「“"'《【]?([^，,。；;：:」”"'》】\\n]{1,40}?)[」”"'》】]?\\s*(?:的)?\\s*${workspaceSuffix}(?:里|中|内)?`, 'u'),
    new RegExp(`[「“"'《【]?([^\\s，,。；;：:」”"'》】]{1,40})[」”"'》】]?\\s*${workspaceSuffix}`, 'u'),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const workspace = match[1].trim()
      .replace(/^[「“"'《【]+|[」”"'》】]+$/gu, '')
      .replace(/^(?:帮我|请|你|在|给|把|对|用)\s*/u, '')
      .replace(/的$/u, '')
      .trim();
    if (workspace && !workspaceStop.test(workspace) && !/^(?:看|查|跑|改|做|写|弄|整|新建|创建)/u.test(workspace)) return workspace;
  }
  return undefined;
}

/**
 * 确定性派单：能确定就把任务交给 DSH，拿不准返回 undefined 交给模型判断。
 * 明确说了工作区、属于查资料/媒体产出、或主人明确点名让小易自己动手时，直接派。
 */
export function delegationFromText(input) {
  const text = String(input ?? '').trim();
  if (!looksLikeToolTask(text)) return undefined;
  const kind = taskKindOf(text);
  const workspace = workspaceOf(text);
  if (workspace) return { isTask: true, task: text, workspace, kind };
  // 消息里写了具体路径/脚本/命令：工作区交给 Host 从路径推导，不再拿「没说工作区」当借口。
  if (hasConcreteTarget(text)) return { isTask: true, task: text, kind };
  // 查资料和媒体产出不依赖代码工作区，用主人默认工作区就能跑。
  if (kind !== 'repo') return { isTask: true, task: text, kind };
  if (strongAction.test(text) && selfSignal.test(text)) return { isTask: true, task: text, kind };
  return undefined;
}

function selectionOf(ctx, selectionOverride) {
  if (selectionOverride?.provider && selectionOverride?.model) return selectionOverride;
  try {
    return ctx?.get?.('agentDefaultModel')?.currentSelection?.();
  } catch { return undefined; }
}

/**
 * 只输出 JSON：{ isTask, workspace, task }。
 * 不确定就不接管，让普通聊天继续。
 */
export async function classifyOwnerWorkIntent(ctx, llm, input, selectionOverride) {
  let service = llm;
  try { service ??= ctx?.get?.('llm'); } catch { /* use injected */ }
  if (!service?.stream || !looksLikeToolTask(input)) return undefined;
  const selection = selectionOf(ctx, selectionOverride);
  if (!selection) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  let raw = '';
  try {
    for await (const chunk of service.stream({
      ...selection, reasoningEffort: 'low', maxTokens: 420,
      system: [
        '判断主人这条消息是不是要把一件实际工作交给 DSH 任务会话去做，而不是让小易在聊天里直接回答或自己动手。只输出 JSON，不要解释。',
        '字段固定为 isTask、workspace、task。',
        'isTask=true：主人要求在某个工作区/项目/仓库里改代码、修问题、跑测试、检查、生成或整理文件、提交、推送、部署，或者要联网查资料、读网页/文件、做图片视频 PPT 文档等需要工具才能完成的活。',
        '即使主人说“你帮我写/你改/你来做”，也是 isTask=true：小易应该把活交给 DSH 任务，而不是自己写。',
        'isTask=false：普通聊天、问功能、问概念、让你解释、让你给建议、让你直接回答问题、只是看一张图或一段文字、问小易自己的记忆和关系。',
        'workspace 只写主人明确提到的工作区/项目名，例如 SIMDM、QQ 机器人；没提到就省略。',
        'task 写完整任务要求，保留主人的原话和约束；不要编造主人没说的目标。',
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
    if (value.isTask !== true) return { isTask: false };
    const task = typeof value.task === 'string' && value.task.trim() ? value.task.trim().slice(0, 3000) : input;
    const workspace = typeof value.workspace === 'string' && value.workspace.trim()
      ? value.workspace.trim().replace(/^[「“"'《【]+|[」”"'》】]+$/gu, '').slice(0, 80)
      : undefined;
    return { isTask: true, task, ...(workspace && { workspace }) };
  } catch { return undefined; }
}
