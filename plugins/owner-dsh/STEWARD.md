# 小易总管与任务中心：安装与使用

总管让主人用一句话把工作区交给小易盯着：空闲时自动开新一轮 DSH 会话，跑完汇报，
需要判断时来问。任务中心则盯着**所有工作区**里的会话：任务完成推 QQ，随时能看总览，
也能让某个任务接着做。设计见 [`docs/DSH-总管-设计.md`](../../docs/DSH-总管-设计.md)。

## 安装

```bash
cd DSH-bot
node scripts/install-steward.mjs            # 预检，不写文件
node scripts/install-steward.mjs --apply --restart --verify
```

安装器会：

- 把 Host 模块复制到 `~/.dsh/owner-dsh-bridge/personal-vN/`（默认在现有版本号上 +1，可用 `STEWARD_VERSION=v37` 指定）；
- 把 QQ 侧模块复制到 `~/.dsh/owner-dsh-bridge/`；
- 把 desktop profile 的 owner-dsh 入口指向 `personal-vN`；
- 备份改动，写 `~/.dsh/owner-dsh-bridge/steward-install.json`；
- `--restart` 重启 launchd 里的 `com.icewind.qqbot`；
- `--verify` 请求 `/steward/status` 与 `/tasks/overview`，确认总管和任务中心在线。

回滚：

```bash
node scripts/install-steward.mjs --rollback
```

桌宠页面改过 `desktop-pet/public/chat.html`、`chat.mjs`，需要重新构建：

```bash
cd desktop-pet && npm run build
open -n "dist/小易.app"
```

## 用法

### 接一条常驻指令

QQ 私聊或桌宠聊天里说：

```
小易，帮我看着 SIMDM 工作区，当没有工作进行的时候，就安排一个新任务，给我跑 5 场实机
```

她会回：

```
接下了。我会盯着「SimDM」：没有工作在跑、安静 15 分钟后，就开「跑 5 场实机」，一共 5 轮。编号 a1b2c3d4。
```

也可以指定安静时间和写法：

```
盯着 SIMDM 工作区，空闲 10 分钟后跑两场实机
盯着 QQ 机器人 工作区，闲下来就做一轮回归检查，跑 3 次
/steward order SimDM | 跑一场实机 | 5 | 10
```

### 小易不自己写文件

小易住在 QQ 机器人进程里，它的工作区通常是只读的。需要改代码、跑测试、生成文件时，
它不会自己动手，而是把活交给一条 **DSH 任务会话**：

```
小易，帮我把 SIMDM 工作区的登录流程改成支持游客模式，再跑一下回归
```

它会回一个任务号，任务在 SIMDM 工作区里真正写入；小易只负责下单、跟任务对话和汇报。
如果没说工作区，它会先问「在哪个工作区做」，不会回退成「我没法写入」。

### 跟任务对话

派出去的任务可以继续聊：

```
任务现在怎么样了
任务到哪了
跟任务说：先别改，只跑测试，把日志贴出来
让它把修改分成两个 commit
```

「任务」默认指最近派出去的那条；结果会回到当前私聊 / 桌宠聊天。
任务还没跑完时，小易会告诉你「还在跑」，过一会儿再问即可。

### 任务总览（所有工作区）

不用先派单，直接问现在所有工作区在跑什么、做到哪了：

```
看看现在任务怎么样了
任务总览
所有工作区的任务进度
现在都在跑什么任务
任务详情 8a2d739f
```

小易会按工作区分组列出任务，带进度条、当前动作和短编号：

```
任务总览 · 3 个工作区 / 6 个任务（2 个在跑）

▸ QQ 机器人
  ▶ 统一任务通知到小易QQ  ▓▓▓▓▓▓░░░░ 62%
     正在：实现任务中心 · 编号 8a2d739f
  ✓ 文档更新 · 11:20 完成 · 编号 4c4e9cf9
```

进度优先按 DSH **时间线（Timeline）任务树**的权重计算；没有任务树的旧会话会回退到
待办清单或「第几轮 · 第几步」。任务完成会主动私聊，不用一直问。

### 让任务继续推进

```
继续 8a2d739f                 # 让这个任务接着做
继续 QQ 机器人                # 让该工作区最近的任务接着做
继续推进
让 QQ 机器人的任务继续
继续 8a2d739f，先把测试跑完     # 带一句具体要求
```

小易会把续跑指令发回任务原来的会话，沿用已有上下文和任务树进度，不新建会话、
不重建任务树。任务还在跑时会提示等这一轮结束。

### 看汇报

```
总管汇报
```

或桌宠聊天窗左上角「易」→「总管」。

### 控制

```
总管停下          # 暂停最近一条
总管继续          # 恢复最近一条
总管取消          # 取消最近一条
总管 重试         # 处理待拍板：重试
总管 保持暂停
总管 取消这条
```

带编号可以精确操作：`总管停下 a1b2c3d4`。

## 一轮是怎么跑的

1. 工作区里没有运行中的会话，且最近活动已超过 `idleMinutes`；
2. 没到每日上限、没在冷却、没有别的总管轮次在跑；
3. 新建一条全新会话，标题「总管 · 工作区 · 第 k/N 轮」；
4. 发结构化 prompt：只做这一轮、不新建常驻指令、直接在工作区根目录操作；
5. 抓 `turn/end` 归档结果，推进轮次；
6. 结果推桌宠 + QQ 单聊；失败累计，连续 3 次暂停并生成决策。

每轮都是新会话，不继承上一轮上下文。

## HTTP 接口

只监听本机 unix socket（`~/.dsh/owner-dsh-bridge/group-personal.sock`），
需要主人身份头：

```
x-qq-scope: c2c
x-qq-sender: <主人的私聊 openid>
```

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/steward/status` | 订单 + 最近运行 + 工作区活动 + brief |
| GET | `/steward/brief` | 一段人话汇报 |
| GET | `/steward/orders` | 订单与待决策 |
| POST | `/steward/orders` | `{ workspace, task, rounds, idleMinutes?, cooldownMinutes?, dailyLimit? }` |
| POST | `/steward/orders/:id/pause` | 暂停 |
| POST | `/steward/orders/:id/resume` | 继续 |
| POST | `/steward/orders/:id/cancel` | 取消 |
| GET | `/steward/runs?limit=10` | 最近运行 |
| GET | `/steward/notifications` | 未送达通知 |
| POST | `/steward/ack` | `{ id }` |
| POST | `/steward/decide` | `{ id, answer: retry\|pause\|cancel }` |
| POST | `/steward/tick` | 立刻巡检一次（排错用，不改变订单） |
| GET | `/tasks/overview` | 所有工作区的任务、进度与短编号 |
| POST | `/tasks/continue` | `{ target?: 编号/工作区, text?: 续跑要求 }` |
| GET | `/tasks/notifications` | 未送达的任务完成/中断通知 |
| POST | `/tasks/ack` | `{ id }` |
| POST | `/tasks/tick` | 立刻扫描一次所有工作区（排错用） |
| GET | `/tasks/status` | 上次扫描时间和错误 |

## 数据与日志

| 路径 | 内容 |
| --- | --- |
| `~/.dsh/owner-dsh-bridge/steward.sqlite` | 订单、运行、通知、决策 |
| `~/.dsh/owner-dsh-bridge/task-center.sqlite` | 任务快照、任务通知 |
| `~/.dsh/owner-dsh-bridge/steward.log` | 每次巡检的步骤耗时与超时，排错先看这里 |
| `~/.dsh/owner-dsh-bridge/steward-install.json` | 本次安装备份索引 |
| 桌宠气泡 | 总管通知（来源 `steward`） |
| QQ 私聊 | 总管通知，5 秒内送达 |

## 排错

### 「总管暂时没接上」

- 桌面 DSH 是否开着？
- `group-personal.sock` 是否存在？
- 安装后是否重载了 desktop profile？改 `cordis.patch.yml` 通常热重载，
  但新入口 ID 有时要重开桌宠/桌面。
- 看 `~/.dsh/owner-dsh-bridge/personal-v20/` 是否包含 `steward.mjs`。

### 「找不到工作区」

工作区必须已经在 DSH 里注册。先在桌面打开一次该工作区，或用完整名称重说。

### 一直不开工

先看 `steward.log` 最近几行，或请求 `/steward/tick` 手动巡检一次：
- 如果 `activity` / `launch` 一直超时，说明桌面 DSH 的会话服务暂时卡住；
- 调度器有 12–25 秒的步骤超时和 120 秒的 tick 看门狗，不会永久卡死。

- 工作区里有会话在跑；
- 最近活动还没超过 `idleMinutes`；
- 到了每日上限；
- 冷却还没过；
- 已有别的总管轮次在跑（全局只允许 1 条）。

「总管汇报」会显示当前轮次和状态。

### QQ 没收到通知

- QQ 机器人是否重启过？（新的 `qq.mjs` / `qq-steward.mjs` / `qq-task-center.mjs` 需要重启才加载）
- 主人的 `qq.json` 是否正确？
- 通知是轮询，最长 5 秒；掉线时会在恢复后补发。

### 任务总览是空的 / 进度不动

- 任务中心住在桌面 DSH 进程里，桌面必须开着；
- 它扫描的是**已登记工作区**里的普通会话；已归档、子代理、空白会话不算；
- 刚完成任务时最多等一个扫描周期（默认 15 秒）；
- 进度读的是会话的时间线任务树；没有任务树的会话只能显示轮次/步数；
- 总管自己开的「总管 · …」轮次和 QQ 直接派单的「小易委派 …」任务有自己的通知，
  任务中心会跳过，避免同一件事播报两遍。

## 安全边界

- 只对主人开放，不进群；
- 单主人最多 4 条订单，总轮数最多 20，每日默认 8 轮；
- 全局最多 1 条总管轮次；
- 默认不自动批准 `bash` 等高风险工具；
- 每轮 prompt 禁止新建/修改常驻指令，防止自我繁殖；
- 任务总览与续跑只走主人私聊，不读群消息、不把任务内容发到群里；
- 安装器备份 + `--rollback`。
