# CloudDeck · 多云主机控制台

一个跑在本机的多云运维面板：把 **AWS / Altare / InstaBox / Kaggle / Simular / 自建 VPS** 放在同一张表里看资源水位和钱。

零外部依赖，只用 Node 内置模块；数据落在 `data/store.json`，不上传任何云端。

## 效果预览

下面 38 秒的导览**带中文解说旁白**，依次讲解总览、云主机、主机详情、账单分析、告警中心、设置六个界面，打开即见系统最终效果：

![CloudDeck 操作导览](docs/demo/clouddeck-demo.gif)

> 更清晰的高清版本：[下载 MP4（1920×1080，带中文解说 + 背景音乐，12 MB）](docs/demo/clouddeck-demo.mp4) · 视频由项目内 [Remotion 源码](remotion-videos/) 生成，改文字或换截图后可重新渲染。GIF 无音轨，MP4 含旁白与 BGM（语音由 edge-tts 合成、音乐程序化生成，均无版权风险）。

## 启动

```bash
cd cloudops
node server.js           # 或 npm start
# 打开 http://127.0.0.1:7788
```

首次启动会自动生成一批演示主机与 35 天历史账单（含 Altare、InstaBox 等条目）。演示数据仅供看板成型，接真实平台后可按需删改。

想清空重来用 `npm run reset`（等价 `node scripts/reset-store.mjs`）：它会先打印当前数据摘要、要求手打 `reset` 确认、自动备份到 `data/store.json.bak.<时间戳>`，检测到服务在跑时会拒绝执行（除非加 `--stop`），写完打印重启命令。详见下文「数据重置」。


## 功能

| 模块 | 说明 |
| --- | --- |
| 总览 | 主机总数 / 在线数、本月支出、按日均推算的月底支出、预算执行、活跃告警；服务商横条；实时资源水位表；免费配额（Kaggle GPU 小时、InstaBox 免费台数） |
| 云主机 | 按状态/服务商/关键词筛选，卡片展示 CPU/内存/磁盘、5 分钟曲线、月成本；点击打开详情抽屉 |
| 主机详情 | 实时曲线（5 分钟）、24 小时趋势、进程 TOP5、规格、计费单价、本月成本、近 14 天成本柱状图、采集状态 |
| 账单分析 | 日支出趋势（30 天）、成本构成（计算/存储/出网）、按主机成本、服务商预算执行、历史账单 |
| 告警中心 | 严重/警告/通知分级，阈值规则与当前最大值对照 |
| 设置 | SSH 自动采集开关与间隔、预算告警阈值、各服务商月度预算、数据与安全说明、重置演示数据 |

## 接入 AWS（EC2 + Cost Explorer）

面板不存 AWS 密钥，所有调用都走本机 **AWS CLI v2**（`aws` 必须在 PATH 里），凭据沿用 CLI 自己的机制。

1. **登录一次**（控制台凭据，会自动续期）：

```bash
aws login          # 打开浏览器完成登录；之后 CLI 自动刷新临时凭据
# 用 SSO 的账号也可以是： aws configure sso --profile 名字
```

2. 顶部「**接入 AWS**」→ 填区域（默认取 CLI 的 region）→「扫描 EC2 实例」→ 勾选 →「导入选中」。

导入做的事：

- `ec2:DescribeInstances` 拉到该区域全部实例（含已停机），按 `InstanceId` 去重，重复导入只更新不重复建；
- `ec2:DescribeInstanceTypes` 取 vCPU / 内存 / GPU 规格；
- 主机记录写入 `mode: aws`，实测连接时用 `cloudwatch:GetMetricStatistics` 取 `CPUUtilization`、`NetworkIn/Out`（5 分钟粒度）；
- 默认勾选「导入后移除 AWS 的模拟主机」，避免真假混在一张表里。

**EC2 默认没有内存和磁盘占用指标**（要装 CloudWatch Agent 才有），所以这类主机这两项显示 `—`，不会拿模拟值冒充。

账单页的「**AWS 真实账单**」卡片读 `ce:GetCostAndUsage`（本月合计、按服务拆分、日趋势）；面板里的月度 KPI 仍是演示数据，两者刻意分开标注。

需要的 IAM 权限：`ec2:DescribeInstances`、`ec2:DescribeInstanceTypes`、`cloudwatch:GetMetricStatistics`、`ce:GetCostAndUsage`。

## 两种数据来源

1. **模拟数据（mock）**：平台 API 未接入时使用，指标由带日周期的随机游走生成，曲线形状稳定可信。
2. **真实采集**：`ssh`（OpenSSH 只读）与 `instabox`（官方 CLI exec）两种，都执行同一份只读脚本。

### InstaBox 怎么接

InstaBox 免费机没有入站 IP，不能 SSH 直连，只能走官方 CLI：

```bash
npx -y instabox@latest ls --json          # 看机器名与状态
npx -y instabox@latest exec app --stdin -- sh -s   # 面板背后就是这条
```

面板里「采集方式」选 `InstaBox CLI 采集`，机器名填 `instabox ls` 里的 `name`（如 `app`），点「实测连接」就会真采。

**多账号**：CLI 只读一个凭据目录，靠 `XDG_CONFIG_HOME` 区分。面板里「InstaBox 账号」留空＝默认账号（`~/.config/instabox`），
选 `profile-2` 则走 `~/.config/instabox-profiles/profile-2/instabox/credentials.json`。每个账号一台免费机，互不干扰。

建第二个账号的凭据目录：

```bash
mkdir -p ~/.config/instabox-profiles/profile-2/instabox
# 在另一个账号下 login 一次，然后把生成的 credentials.json 拷进上面这个目录
XDG_CONFIG_HOME=~/.config/instabox-profiles/profile-2 npx -y instabox@latest ls --json
```

`probe-instabox.js` 只给子进程注入 `XDG_CONFIG_HOME`，不会改你的全局配置，也不会在两个目录间搬 token。

认证两条路，二选一：本机已 `login` 过就直接用 `~/.config/instabox/credentials.json`；自动化场景（CI、另一台机器）用 `INSTABOX_API_KEY` 环境变量，不要把 key 写进仓库或面板。
`lib/probe-instabox.js` 会自动找 npx 缓存里的 CLI 入口（约 3-4 秒一次），找不到才回退到 `npx`（约 7 秒）。

免费套餐限制：**1 台机器**、4 vCPU / 8 GiB、空闲 30 分钟自动休眠、单次最长 480 分钟。因此别把采集间隔设得太短 —— 每次 `exec` 都会唤醒机器并重置空闲计时。

### SSH 采集怎么用

1. 在 `~/.ssh/config` 里给主机起别名，例如：

```
Host altare-node
    HostName sg-sgp03.your-sandbox.example
    Port 22xxx
    User root
    IdentityFile ~/.ssh/altare_ed25519
    # 需要经本机代理出网时加这一行；注意通配块要写成 Host altare-* ... 才会命中别名
    ProxyCommand python ~/.ssh/proxycmd-altare.py %h %p
```

2. 配好免密（`ssh-copy-id altare-node` 或直接放公钥），确保 `ssh altare-node hostname` 不用输密码。
3. 在面板里「添加主机」→ 采集方式选 `SSH 只读采集` → SSH 别名填 `altare-node` 或 `altare-node-ams`。
4. 打开该主机详情，点「**实测连接**」。

采集脚本只执行：`hostname`、`/etc/os-release`、`/proc/stat`、`/proc/meminfo`、`/sys/fs/cgroup/*`、`df`、`/proc/uptime`、`/proc/loadavg`、`/proc/net/dev`、`ps`。全部只读。

**指标口径**：沙箱是共享宿主机，`/proc/stat` 读到的是整台机器的 CPU。采集脚本优先读 cgroup v2（`cpu.stat` + `cpu.max`、`memory.current/max`），把 CPU 与内存换算成**容器自身的配额占比**；磁盘只能看到宿主机 overlay，所以「磁盘 91%」是宿主机共享盘紧张，不是你的沙箱配额用满。

失败最常见的四种原因：沙箱已被回收（`Connection timed out`）、`~/.ssh/config` 没有该别名、没配免密导致 `BatchMode` 直接拒绝、`ProxyCommand` 的通配 `Host` 没匹配到别名（写成 `Host altare-* *.altare.global` 才生效）。

## 数据重置

界面上没有「重置」按钮 —— 一次误点就会抹掉全部真实主机与账单。重置只能从命令行做：

```bash
node scripts/reset-store.mjs --dry-run   # 先看影响范围，不动任何文件
node scripts/reset-store.mjs             # 交互式：手打 reset 确认 → 自动备份 → 写盘
node scripts/reset-store.mjs --stop      # 服务在跑时，让脚本先停服再重置
```

它会依次：打印当前主机数/账单数/本月真实支出 → 要求输入 `reset` 两个字 → 备份到 `data/store.json.bak.<YYYY-MM-DD-HHmm>` → 原子写入 seed 数据 → 打印重启命令。

**服务在跑时脚本会拒绝执行**（返回 3）：进程内存里存着旧数据，下一次采集就会把文件覆盖回去，直接改文件是无效的。

回滚：`cp "data/store.json.bak.<时间戳>" "data/store.json"`，再启动服务。目录里可能有多个备份，注意指定具体某一份。

`POST /api/reset` 默认返回 403；只有以 `CLOUDOPS_ALLOW_RESET=1` 启动服务时才执行，且内部也会先备份。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 全部状态：主机 + 指标 + 告警 + 汇总 |
| GET | `/api/billing` | 账单聚合（趋势、按服务商/主机/计费项、预算、发票） |
| GET | `/api/host/:id` | 单机详情（含 24h 历史、14 天成本、进程） |
| POST | `/api/host/:id/probe` | 执行一次真实 SSH 采集 |
| POST | `/api/host/:id/power` | `{"action":"start"｜"stop"}`，仅改本地状态标记 |
| POST | `/api/hosts` | 新增主机 |
| PATCH | `/api/hosts/:id` | 修改主机 |
| DELETE | `/api/hosts/:id` | 删除主机（连带账单） |
| POST | `/api/settings` | 更新设置（autoProbe / probeIntervalSec / budgetAlertPct） |
| POST | `/api/budgets` | 批量更新服务商预算 |
| GET | `/api/backup` | 导出当前 `store.json` 作为附件下载 |
| POST | `/api/reset` | 重置为演示数据 · **默认禁用（403）**，需 `CLOUDOPS_ALLOW_RESET=1` 才执行，且会先自动备份 |

## 说明与边界

- 面板**不保存**任何云平台密钥。AWS / Simular 的账单与指标目前是演示数据；要接真实 API，在 `lib/` 下加一个 adapter，把 `costPerHour`/指标喂给 `Simulator.applyProbe()` 即可。
- 「开机 / 停机」只改变本地状态，不会真的调用云 API（避免误操作真实实例）。
- **破坏性操作默认关闭**：`POST /api/reset` 会抹掉全部主机与账单，因此默认返回 403；确需重置请以 `CLOUDOPS_ALLOW_RESET=1` 启动（会先自动备份到 `data/store.json.bak.*`）。界面上的重置按钮已移除，只保留「导出当前数据」。
- 服务只监听 `127.0.0.1`，不对外暴露。
- 预算按「自然月」统计；结转与预付额度未建模。
