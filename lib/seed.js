'use strict';
/* 种子数据：多云服务商 + 主机 + 历史账单   —— 首次启动写入 data/store.json */

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261121);
const ri = (min, max) => min + Math.floor(rnd() * (max - min + 1));
const rf = (min, max) => min + rnd() * (max - min);

const PROVIDERS = [
  {
    id: 'aws', name: 'Amazon Web Services', short: 'AWS', kind: 'aws',
    color: '#ff9d2e', consoleUrl: 'https://console.aws.amazon.com/ec2',
    billingMode: '按秒计费 · 月结', authMode: 'Access Key',
    note: 'EC2 实例 / EBS 存储 / 出网流量分别计费'
  },
  {
    id: 'altare', name: 'Altare Sandbox', short: 'ALT', kind: 'altare',
    color: '#22d39b', consoleUrl: 'https://altare.gg',
    billingMode: '免费沙箱 · 无账单', authMode: 'SSH 密钥',
    note: '容器沙箱，当前免费使用（不产生费用）；随机外网端口，走 ~/.ssh/config 别名采集'
  },
  {
    id: 'instabox', name: 'InstaBox 免费云机', short: 'INS', kind: 'instabox',
    color: '#8b7cff', consoleUrl: 'https://instabox.io',
    billingMode: '免费额度 · 无账单', authMode: 'SSH 密钥',
    note: '免费实例有休眠策略，长期无流量会回收'
  },
  {
    id: 'kaggle', name: 'Kaggle Notebooks', short: 'KGL', kind: 'kaggle',
    color: '#20beff', consoleUrl: 'https://www.kaggle.com/code',
    billingMode: '免费 GPU 配额 30h/周', authMode: '账号 Cookie',
    note: '只统计配额消耗，不产生现金账单'
  },
  {
    id: 'simular', name: 'Simular AI Cloud', short: 'SIM', kind: 'simular',
    color: '#f5a524', consoleUrl: 'https://simular.ai',
    billingMode: '按 GPU 小时计费', authMode: 'API Token',
    note: 'GPU 实例按秒计费，A10 / A100 两档'
  },
  {
    id: 'vps', name: '自建 / 其他 VPS', short: 'VPS', kind: 'generic',
    color: '#8b9ab3', consoleUrl: '',
    billingMode: '月付 / 年付', authMode: 'SSH 密钥',
    note: '手工登记的小厂 VPS、家用服务器'
  }
];

const HOSTS = [
  // ---- AWS ----
  {
    id: 'h-aws-web', providerId: 'aws', name: 'prod-web-01', region: 'us-east-1', ip: '203.0.113.11',
    mode: 'mock', role: 'Web 前端 / Nginx', status: 'running',
    specs: { vcpu: 2, ramGB: 4, diskGB: 40, gpu: '' }, costPerHour: 0.0416,
    tags: ['生产', '对外'], note: 'ALB 后端主节点，跑静态站与 SSR'
  },
  {
    id: 'h-aws-api', providerId: 'aws', name: 'api-gateway-02', region: 'ap-northeast-1', ip: '203.0.113.12',
    mode: 'mock', role: 'API 网关 / Node', status: 'running',
    specs: { vcpu: 2, ramGB: 4, diskGB: 60, gpu: '' }, costPerHour: 0.085,
    tags: ['生产', '核心'], note: 'c6i.large，承载对外 API'
  },
  {
    id: 'h-aws-batch', providerId: 'aws', name: 'batch-worker-03', region: 'eu-west-1', ip: '203.0.113.13',
    mode: 'mock', role: '批处理 / Spot', status: 'warn',
    specs: { vcpu: 4, ramGB: 8, diskGB: 80, gpu: '' }, costPerHour: 0.021,
    tags: ['Spot', '可中断'], note: 'Spot 实例，最近 24h 被中断 2 次'
  },
  // ---- Altare（真实 SSH 采集，默认关闭自动探测；名下只剩 2 台沙箱）----
  {
    id: 'h-alt-sg', providerId: 'altare', name: 'sandbox-sg', region: 'sg-sgp03', ip: '—',
    mode: 'ssh', sshAlias: 'altare-node', role: '代理节点', status: 'running',
    specs: { vcpu: 2, ramGB: 2, diskGB: 20, gpu: '' }, costPerHour: 0,
    tags: ['沙箱', 'sing-box', '新加坡', '免费'], note: '容器沙箱，跑 sing-box 代理；SSH 别名 altare-node（免费额度，不产生费用）'
  },
  {
    id: 'h-alt-ams', providerId: 'altare', name: 'sandbox-ams', region: 'nl-ams03', ip: '—',
    mode: 'ssh', sshAlias: 'altare-node-ams', role: '代理节点 / 异地冗余', status: 'running',
    specs: { vcpu: 2, ramGB: 2, diskGB: 20, gpu: '' }, costPerHour: 0,
    tags: ['沙箱', '欧洲', '免费'], note: '阿姆斯特丹出口，异地冗余；SSH 别名 altare-node-ams（免费额度，不产生费用）'
  },
  // ---- InstaBox（两个账号各 1 台免费机，走官方 CLI 采集，没有入站 IP）----
  {
    id: 'h-ins-app', providerId: 'instabox', name: 'instabox-a', region: 'instabox/free', ip: '—',
    mode: 'instabox', instaboxName: 'box-a', instaboxProfile: '', role: '生产 / Docker', status: 'running',
    specs: { vcpu: 4, ramGB: 8, diskGB: 20, gpu: '' }, costPerHour: 0,
    tags: ['免费', 'microVM', '真实采集', '默认账号'], note: '默认账号（~/.config/instabox）的免费机 box-a：4 vCPU / 8 GiB，30 分钟空闲自动休眠，CLI exec 采集'
  },
  {
    id: 'h-ins-yes', providerId: 'instabox', name: 'instabox-b', region: 'instabox/free', ip: '—',
    mode: 'instabox', instaboxName: 'box-b', instaboxProfile: 'profile-2', role: '备用 / 实验', status: 'running',
    specs: { vcpu: 4, ramGB: 8, diskGB: 20, gpu: '' }, costPerHour: 0,
    tags: ['免费', 'microVM', '真实采集', '第二账号'], note: '第二账号 profile-2（~/.config/instabox-profiles/profile-2）的免费机 box-b：4 vCPU / 8 GiB'
  },
  // ---- Kaggle ----
  {
    id: 'h-kgl-t4', providerId: 'kaggle', name: 'kaggle-gpu-t4', region: 'us-central1', ip: '—',
    mode: 'mock', role: '模型训练', status: 'running',
    specs: { vcpu: 4, ramGB: 29, diskGB: 20, gpu: 'T4 ×2' }, costPerHour: 0,
    tags: ['免费 GPU', '配额'], note: '每周 30 GPU 小时免费额度'
  },
  {
    id: 'h-kgl-cpu', providerId: 'kaggle', name: 'kaggle-cpu-eda', region: 'us-central1', ip: '—',
    mode: 'mock', role: '数据分析', status: 'idle',
    specs: { vcpu: 4, ramGB: 30, diskGB: 20, gpu: '' }, costPerHour: 0,
    tags: ['免费 CPU'], note: 'EDA / 打榜脚本'
  },
  // ---- Simular ----
  {
    id: 'h-sim-a10', providerId: 'simular', name: 'simular-agent-01', region: 'us-west-2', ip: '—',
    mode: 'mock', role: 'Agent 推理', status: 'running',
    specs: { vcpu: 8, ramGB: 32, diskGB: 100, gpu: 'A10 24G' }, costPerHour: 0.09, costMock: true,
    tags: ['GPU', '推理', '模拟'], note: '常驻推理服务，按秒计费（演示主机，费用为模拟值）'
  },
  {
    id: 'h-sim-batch', providerId: 'simular', name: 'simular-batch-02', region: 'us-east-1', ip: '—',
    mode: 'mock', role: '批量推理', status: 'idle',
    specs: { vcpu: 8, ramGB: 32, diskGB: 100, gpu: 'A100 40G' }, costPerHour: 0.05, costMock: true,
    tags: ['GPU', '按需', '模拟'], note: '只在夜间批任务时开机（演示主机，费用为模拟值）'
  },
  // ---- 自建 ----
  {
    id: 'h-vps-bak', providerId: 'vps', name: 'vps-backup', region: 'hk-02', ip: '203.0.113.14',
    mode: 'mock', role: '备份 / 备份仓库', status: 'running',
    specs: { vcpu: 2, ramGB: 2, diskGB: 80, gpu: '' }, costPerHour: 0.0069,
    tags: ['月付 $5'], note: 'restic 备份仓库，月付 5 美元'
  }
];

/* 近 35 天账单：按主机逐日生成，周末略降，带轻微增长趋势 */
function buildBilling(hosts) {
  const entries = [];
  const today = new Date();
  for (let d = 34; d >= 0; d--) {
    const day = new Date(today.getTime() - d * 86400000);
    const key = day.toISOString().slice(0, 10);
    const weekend = [0, 6].includes(day.getDay());
    for (const h of hosts) {
      if (h.costPerHour <= 0) continue;
      const daily = h.costPerHour * 24;
      // 停机中的机器只算半天
      const dutyFactor = h.status === 'stopped' ? 0 : (h.status === 'idle' ? 0.25 : 1);
      if (dutyFactor === 0) continue;
      const base = daily * dutyFactor * (weekend ? 0.78 : 1) * (1 + (34 - d) * 0.0012);
      const compute = +(base * rf(0.93, 1.05)).toFixed(4);
      const mock = !!h.costMock; // 演示数据，不计入真实支出
      entries.push({ date: key, hostId: h.id, providerId: h.providerId, kind: 'compute', amount: compute, mock });
      // AWS 额外存储 + 出网流量
      if (h.providerId === 'aws') {
        entries.push({ date: key, hostId: h.id, providerId: 'aws', kind: 'storage', amount: +(h.specs.diskGB * 0.0001 * rf(0.9, 1.2)).toFixed(4), mock });
        entries.push({ date: key, hostId: h.id, providerId: 'aws', kind: 'egress', amount: +(rf(0.02, 0.16)).toFixed(4), mock });
      }
      if (h.providerId === 'simular') {
        entries.push({ date: key, hostId: h.id, providerId: 'simular', kind: 'storage', amount: +rf(0.01, 0.05).toFixed(4), mock });
      }
    }
  }
  return entries;
}

/* 历史月结发票 */
function buildInvoices() {
  const now = new Date();
  const list = [];
  const months = [];
  for (let i = 3; i >= 1; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  const pairs = [['aws', 140], ['simular', 62], ['vps', 5]];
  for (const m of months) {
    for (const [providerId, base] of pairs) {
      list.push({
        id: `inv-${m}-${providerId}`, month: m, providerId,
        amount: +(base * rf(0.82, 1.18)).toFixed(2),
        status: 'paid', issuedAt: `${m}-01`, paidAt: `${m}-03`,
        mock: true
      });
    }
  }
  return list;
}

function buildStore() {
  const hosts = HOSTS.map(h => ({
    ...h,
    createdAt: new Date(Date.now() - ri(20, 300) * 86400000).toISOString(),
    autoProbe: false,
    lastProbe: null
  }));
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    settings: {
      autoProbe: false,
      probeIntervalSec: 45,
      budgetAlertPct: 80,
      currency: 'USD',
      usdToCny: 7.12
    },
    budgets: { aws: 150, altare: 0, instabox: 0, kaggle: 0, simular: 90, vps: 10 },
    providers: PROVIDERS,
    hosts,
    billing: buildBilling(hosts),
    invoices: buildInvoices(),
    quota: {
      kaggle: { label: '本周 GPU 配额', unit: '小时', limit: 30, used: 11.4, resetInDays: 3 },
      instabox: { label: '免费实例额度（2 账号）', unit: '台', limit: 2, used: 2, resetInDays: 0 }
    },
    incidents: [
      { id: 'inc-1', hostId: 'h-aws-batch', level: 'warn', mock: true, title: 'Spot 实例被中断', detail: 'batch-worker-03 于 04:12 收到 Spot 中断通知，已自动重启任务', at: new Date(Date.now() - 3.2 * 3600e3).toISOString() },
      { id: 'inc-2', hostId: 'h-ins-app', level: 'info', mock: true, title: '平台自动唤醒', detail: 'instabox-a 因入口访问从空闲休眠恢复，30 分钟无活动会再次休眠', at: new Date(Date.now() - 9 * 3600e3).toISOString() },
      { id: 'inc-3', hostId: 'h-aws-api', level: 'ok', mock: true, title: '发布完成', detail: 'api-gateway-02 滚动发布 v2.14.3 完成，无异常', at: new Date(Date.now() - 26 * 3600e3).toISOString() }
    ]
  };
}

module.exports = { buildStore, PROVIDERS, HOSTS, mulberry32 };
