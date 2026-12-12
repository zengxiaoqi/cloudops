'use strict';
const fs = require('fs');
const path = require('path');
const { buildStore } = require('./seed');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

class Store {
  constructor() {
    this.ensure();
    this.data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    this.rev = 0;
  }

  ensure() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(STORE_FILE)) {
      fs.writeFileSync(STORE_FILE, JSON.stringify(buildStore(), null, 2), 'utf8');
    }
  }

  save() {
    this.rev++;
    try {
      const tmp = STORE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, STORE_FILE);
    } catch (e) {
      console.error('[store] 保存失败:', e.message);
    }
  }

  /** 把当前数据文件复制一份存档，返回备份路径（失败返回 null）。用于任何破坏性操作之前 */
  backup(tag = 'bak') {
    try {
      if (!fs.existsSync(STORE_FILE)) return null;
      const ts = new Date().toISOString().replace(/[:]/g, '').replace('T', '-').slice(0, 15);
      const dst = `${STORE_FILE}.${tag}.${ts}`;
      fs.copyFileSync(STORE_FILE, dst);
      return dst;
    } catch (e) {
      console.error('[store] 备份失败:', e.message);
      return null;
    }
  }

  reset() {
    this.backup('bak'); // 双保险：即便调用方忘了备份，这里也会留档
    fs.writeFileSync(STORE_FILE, JSON.stringify(buildStore(), null, 2), 'utf8');
    this.data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    this.rev++;
  }

  hosts() { return this.data.hosts; }
  host(id) { return this.data.hosts.find(h => h.id === id); }
  provider(id) { return this.data.providers.find(p => p.id === id); }

  addHost(input) {
    const id = 'h-' + Math.random().toString(36).slice(2, 8);
    const host = {
      id,
      providerId: input.providerId,
      name: input.name,
      region: input.region || 'custom',
      ip: input.ip || '—',
      mode: input.mode || 'mock',
      sshAlias: input.sshAlias || '',
      instaboxName: input.instaboxName || '',
      instaboxProfile: input.instaboxProfile || '',
      awsInstanceId: input.awsInstanceId || '',
      awsRegion: input.awsRegion || '',
      awsProfile: input.awsProfile || '',
      role: input.role || '自定义',
      status: 'running',
      specs: {
        vcpu: Number(input.vcpu) || 1,
        ramGB: Number(input.ramGB) || 1,
        diskGB: Number(input.diskGB) || 10,
        gpu: input.gpu || ''
      },
      costPerHour: Number(input.costPerHour) || 0,
      tags: (input.tags || '').split(/[,，\s]+/).filter(Boolean),
      note: input.note || '',
      createdAt: new Date().toISOString(),
      autoProbe: false,
      lastProbe: null
    };
    this.data.hosts.push(host);
    this.save();
    return host;
  }

  updateHost(id, patch) {
    const h = this.host(id);
    if (!h) return null;
    const allow = ['name', 'region', 'ip', 'mode', 'sshAlias', 'role', 'status', 'costPerHour', 'costMock', 'note', 'autoProbe', 'tags', 'instaboxName', 'instaboxProfile', 'awsInstanceId', 'awsRegion', 'awsProfile', 'sshHost', 'sshUser', 'sshKey', 'sshPort'];
    for (const k of allow) if (patch[k] !== undefined) h[k] = patch[k];
    if (patch.specs) h.specs = { ...h.specs, ...patch.specs };
    if (patch.vcpu) h.specs.vcpu = Number(patch.vcpu);
    if (patch.ramGB) h.specs.ramGB = Number(patch.ramGB);
    if (patch.diskGB) h.specs.diskGB = Number(patch.diskGB);
    if (patch.gpu !== undefined) h.specs.gpu = patch.gpu;
    this.save();
    return h;
  }

  removeHost(id) {
    const i = this.data.hosts.findIndex(h => h.id === id);
    if (i < 0) return false;
    this.data.hosts.splice(i, 1);
    this.data.billing = this.data.billing.filter(e => e.hostId !== id);
    this.save();
    return true;
  }
}

/* ---------- 账单聚合 ---------- */
function monthKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function billingSummary(store) {
  const data = store.data;
  const now = new Date();
  const cur = monthKey(now);
  const lastD = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const last = monthKey(lastD);
  const todayKey = now.toISOString().slice(0, 10);

  const byProvider = {};
  const byHost = {};
  const byKind = {};
  const daily = {};
  let monthTotal = 0, lastTotal = 0, todayTotal = 0, mockMonthTotal = 0;

  for (const p of data.providers) byProvider[p.id] = 0;

  for (const e of data.billing) {
    const dk = e.date.slice(0, 7);
    // 模拟主机的金额是演示数据，绝不能混进「真实支出」里
    if (e.mock) {
      if (dk === cur) mockMonthTotal += e.amount;
      continue;
    }
    // 30 天日趋势需要跨月累计，否则月初会出现断崖
    daily[e.date] = (daily[e.date] || 0) + e.amount;
    if (dk === cur) {
      monthTotal += e.amount;
      byProvider[e.providerId] = (byProvider[e.providerId] || 0) + e.amount;
      byHost[e.hostId] = (byHost[e.hostId] || 0) + e.amount;
      byKind[e.kind] = (byKind[e.kind] || 0) + e.amount;
      if (e.date === todayKey) todayTotal += e.amount;
    } else if (dk === last) {
      lastTotal += e.amount;
    }
  }

  // 最近 30 天日趋势
  const trend = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    const k = d.toISOString().slice(0, 10);
    trend.push({ date: k, amount: +(daily[k] || 0).toFixed(2) });
  }
  const dayNo = now.getDate();
  const projected = dayNo > 0 ? (monthTotal / dayNo) * new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() : monthTotal;

  const budgetTotal = Object.values(data.budgets).reduce((a, b) => a + b, 0);

  return {
    currency: data.settings.currency,
    month: cur,
    monthTotal: +monthTotal.toFixed(2),
    mockMonthTotal: +mockMonthTotal.toFixed(2),
    lastMonthTotal: +lastTotal.toFixed(2),
    todayTotal: +todayTotal.toFixed(2),
    avgPerDay: +(monthTotal / Math.max(1, dayNo)).toFixed(2),
    projected: +projected.toFixed(2),
    budgetTotal,
    budgetUsedPct: budgetTotal > 0 ? +(monthTotal / budgetTotal * 100).toFixed(1) : 0,
    byProvider: Object.entries(byProvider).map(([id, amount]) => ({
      providerId: id,
      name: (data.providers.find(p => p.id === id) || {}).name || id,
      color: (data.providers.find(p => p.id === id) || {}).color || '#888',
      amount: +amount.toFixed(2),
      budget: data.budgets[id] || 0
    })).sort((a, b) => b.amount - a.amount),
    byHost: Object.entries(byHost).map(([id, amount]) => {
      const h = store.host(id);
      return {
        hostId: id, name: h ? h.name : id, providerId: h ? h.providerId : '',
        amount: +amount.toFixed(2)
      };
    }).sort((a, b) => b.amount - a.amount),
    byKind: Object.entries(byKind).map(([kind, amount]) => ({ kind, amount: +amount.toFixed(2) }))
      .sort((a, b) => b.amount - a.amount),
    trend,
    invoices: data.invoices
  };
}

/* ---------- 告警 ---------- */
function computeAlerts(store, metricsMap) {
  const data = store.data;
  const sum = billingSummary(store);
  const out = [];

  for (const p of sum.byProvider) {
    if (p.budget > 0 && p.amount / p.budget * 100 >= data.settings.budgetAlertPct) {
      out.push({
        id: `budget-${p.providerId}`,
        level: p.amount >= p.budget ? 'danger' : 'warn',
        title: p.amount >= p.budget ? `${p.name} 已超预算` : `${p.name} 预算接近上限`,
        detail: `本月已支出 $${p.amount.toFixed(2)} / 预算 $${p.budget}（${(p.amount / p.budget * 100).toFixed(0)}%）`,
        at: new Date().toISOString(),
        hostId: null
      });
    }
  }

  // 按当前日均推算的月底超支预警
  if (sum.budgetTotal > 0 && sum.projected > sum.budgetTotal * 0.95) {
    out.push({
      id: 'budget-projection',
      level: sum.projected > sum.budgetTotal ? 'danger' : 'warn',
      title: sum.projected > sum.budgetTotal ? '按当前速率月底将超总预算' : '按当前速率月底接近总预算',
      detail: `预计月底支出 $${sum.projected.toFixed(2)}，总预算 $${sum.budgetTotal}（${(sum.projected / sum.budgetTotal * 100).toFixed(0)}%）`,
      at: new Date().toISOString(),
      hostId: null
    });
  }

  // AWS 凭据过期是全局性问题：账单停更，但主机此时已走 SSH 旁路照常采集
  const awsAuth = data.hosts.find((h) => h.awsAuthIssue) || null;
  if (awsAuth) {
    out.push({
      id: 'aws-auth', level: 'info',
      title: 'AWS 凭据已过期',
      detail: '账单与 CloudWatch 采集暂停，主机负载已切到 SSH 旁路继续采。终端执行 `aws login` 后自动恢复。',
      at: awsAuth.awsAuthIssue.at || new Date().toISOString(),
      hostId: null
    });
  }

  for (const h of data.hosts) {
    const m = metricsMap.get(h.id);
    if (h.status === 'offline') {
      out.push({ id: `off-${h.id}`, level: 'danger', title: `${h.name} 失联`, detail: `最近一次探测失败${h.lastProbe && h.lastProbe.error ? '：' + h.lastProbe.error : ''}`, at: (h.lastProbe && h.lastProbe.at) || new Date().toISOString(), hostId: h.id });
      continue;
    }
    // 采集通道故障（凭据过期等）：单独提示，不冒充「主机失联」
    if (h.probeBlocked) {
      out.push({
        id: `blocked-${h.id}`, level: 'info',
        title: `${h.name} 无法采集（凭据问题）`,
        detail: (h.probeBlocked.message || '采集通道异常') + '。主机状态保持上次已知值，不代表已停机。',
        at: h.probeBlocked.at || new Date().toISOString(), hostId: h.id
      });
      continue;
    }
    if (!m) continue;
    if (m.cpu > 85) out.push({ id: `cpu-${h.id}`, level: 'warn', title: `${h.name} CPU 过载`, detail: `当前 ${m.cpu.toFixed(0)}%，持续高于 85% 阈值`, at: new Date().toISOString(), hostId: h.id });
    if (typeof m.disk === 'number' && m.disk > 88) {
      const shared = h.lastProbe && h.lastProbe.ok && h.lastProbe.scope === 'container';
      out.push({
        id: `disk-${h.id}`, level: 'danger', title: `${h.name} 磁盘告急`,
        detail: shared
          ? `沙箱内根分区已用 ${m.disk.toFixed(0)}%，这是宿主机共享磁盘（不是你的配额），满了会连带影响同宿主所有沙箱`
          : `根分区已用 ${m.disk.toFixed(0)}%，建议清理或扩容`,
        at: new Date().toISOString(), hostId: h.id
      });
    }
    if (typeof m.mem === 'number' && m.mem > 92) out.push({ id: `mem-${h.id}`, level: 'warn', title: `${h.name} 内存紧张`, detail: `内存占用 ${m.mem.toFixed(0)}%`, at: new Date().toISOString(), hostId: h.id });
  }

  const kg = data.quota.kaggle;
  if (kg && kg.used / kg.limit >= 0.8) {
    out.push({ id: 'quota-kaggle', level: 'warn', title: 'Kaggle GPU 配额即将用完', detail: `本周期已用 ${kg.used}/${kg.limit} 小时，${kg.resetInDays} 天后重置`, at: new Date().toISOString(), hostId: null });
  }

  for (const inc of data.incidents) {
    out.push({ id: inc.id, level: inc.level, title: inc.title, detail: inc.detail, at: inc.at, hostId: inc.hostId, historical: true, mock: !!inc.mock });
  }

  const order = { danger: 0, warn: 1, info: 2, ok: 3 };
  return out.sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9));
}

module.exports = { Store, billingSummary, computeAlerts, monthKey };
