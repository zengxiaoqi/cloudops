'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { Store, billingSummary, computeAlerts } = require('./lib/store');
const { Simulator } = require('./lib/sim');
const { probeHost } = require('./lib/probe');
const { probeInstabox } = require('./lib/probe-instabox');
const awsApi = require('./lib/aws');
const kaggleApi = require('./lib/kaggle');
const colabApi = require('./lib/colab');
const runpodApi = require('./lib/runpod');

const PORT = Number(process.env.PORT) || 7788;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');

const store = new Store();
const sim = new Simulator(store);

// AWS 账单缓存：单次全量回源约 20s（6 次 Cost Explorer 串行），而费用数据本身有几小时延迟，
// 没必要每次打开账单页都重查。（与下方模拟账单的 billingCache() 是两回事）
//
// 注意：Cost Explorer **API 每次请求 $0.01**（控制台不收费，API 收）。一次回源 = 6 请求 = $0.06，
// 所以 TTL 不能短：10 分钟意味着天天开着看就可能是几美元/月，比一台 t4g.micro 还贵。
// 账单数据每天只更新数次，6 小时足够；需要立刻看最新就点「刷新」走 force=1。
const awsBillCache = new Map();
const AWS_BILL_TTL_MS = 6 * 60 * 60 * 1000;

// Kaggle 配额/notebook 缓存（CLI 全量约 8s，缓存 5 分钟）
let kaggleCache = null;
const KAGGLE_TTL_MS = 5 * 60 * 1000;

// Colab（官方 colaboratory API）：成功缓存 3 分钟；失败只缓存 60 秒，
// 这样换节点/补凭据之后不用等太久就会重试。
let colabCache = null;
const COLAB_TTL_OK_MS = 3 * 60 * 1000;
const COLAB_TTL_FAIL_MS = 60 * 1000;

// RunPod（GraphQL）：余额与 Pod 状态变化以分钟级计，60 秒缓存够用
let runpodCache = null;
const RUNPOD_TTL_MS = 60 * 1000;

// 把 kaggle quota 的真实数值回写进 store.data.quota.kaggle。
// 否则告警规则、summary.gpuHoursWeek、免费额度面板会各自读到旧的模拟值（11.4/30），
// 和真实配额（如 8.8/30）对不上，同一个数字在页面上出现两个版本。
function syncKaggleQuota(o) {
  const gpu = (o.quotas || []).find((x) => x.resource === 'GPU');
  const q = store.data.quota && store.data.quota.kaggle;
  if (!gpu || !q) return;
  const next = {
    used: gpu.usedH,
    limit: gpu.totalH,
    resetInDays: gpu.refreshAt
      ? Math.max(0, Math.ceil((new Date(gpu.refreshAt).getTime() - Date.now()) / 86400000))
      : q.resetInDays
  };
  if (q.used === next.used && q.limit === next.limit && q.resetInDays === next.resetInDays && q.real) return;
  Object.assign(q, next, { real: true, unit: '小时', label: '本周 GPU 配额' });
  try { store.save(); } catch (_) { /* 落盘失败不影响内存态 */ }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { reject(new Error('body too large')); req.destroy(); return; }
      raw += c;
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

/* ---------------- 组装状态 ---------------- */
function hostView(h, metrics) {
  const m = metrics || {};
  const sum = billingCache();
  const stopped = h.status === 'stopped' || h.status === 'offline';
  return {
    id: h.id, providerId: h.providerId, name: h.name, region: h.region, ip: h.ip,
    mode: h.mode, sshAlias: h.sshAlias || '', instaboxName: h.instaboxName || '', instaboxProfile: h.instaboxProfile || '',
    awsInstanceId: h.awsInstanceId || '', awsRegion: h.awsRegion || '', awsProfile: h.awsProfile || '',
    role: h.role, status: h.status,
    specs: h.specs, costPerHour: h.costPerHour, tags: h.tags, note: h.note,
    createdAt: h.createdAt, autoProbe: !!h.autoProbe, lastProbe: h.lastProbe,
    // 采集通道受阻（如 AWS 凭据过期）：前端据此显示「无法采集」而不是「失联」
    probeBlocked: h.probeBlocked || null,
    metrics: m.cpu === undefined ? null : {
      cpu: stopped ? 0 : m.cpu, mem: stopped ? 0 : m.mem, disk: m.disk,
      netIn: stopped ? 0 : m.netIn, netOut: stopped ? 0 : m.netOut,
      uptime: m.uptime, load: m.load, diskUsedGB: m.diskUsedGB, diskTotalGB: m.diskTotalGB,
      source: m.source, procs: m.procs, live: m.live, history: m.history
    },
    cost: {
      month: +(sum.byHost.find(x => x.hostId === h.id) || {}).amount || 0,
      daily: +((h.costPerHour || 0) * 24 * (h.status === 'stopped' ? 0 : h.status === 'idle' ? 0.25 : 1)).toFixed(2)
    }
  };
}

let _sumCache = { at: 0, value: null };
function billingCache() {
  if (!_sumCache.value || Date.now() - _sumCache.at > 2000) {
    _sumCache = { at: Date.now(), value: billingSummary(store) };
  }
  return _sumCache.value;
}

function instaboxAccounts() {
  const fs = require('fs');
  const path2 = require('path');
  const os = require('os');
  const out = [];
  if (fs.existsSync(path2.join(os.homedir(), '.config', 'instabox', 'credentials.json'))) {
    out.push({ profile: '', label: '默认账号（~/.config/instabox）' });
  }
  const root = path2.join(os.homedir(), '.config', 'instabox-profiles');
  if (fs.existsSync(root)) {
    for (const name of fs.readdirSync(root)) {
      if (fs.existsSync(path2.join(root, name, 'instabox', 'credentials.json'))) {
        out.push({ profile: name, label: '账号 ' + name });
      }
    }
  }
  return out;
}

function buildState() {
  const metrics = sim.snapshot();
  const sum = billingCache();
  const data = store.data;
  const hosts = data.hosts.map(h => hostView(h, metrics.get(h.id)));
  const alerts = computeAlerts(store, metrics);

  const online = hosts.filter(h => h.status === 'running' || h.status === 'warn' || h.status === 'idle').length;
  const activeMetrics = hosts.map(h => h.metrics).filter(m => m && (m.cpu > 0));
  const cpuAvg = activeMetrics.length ? activeMetrics.reduce((a, m) => a + m.cpu, 0) / activeMetrics.length : 0;
  const memKnown = activeMetrics.filter((m) => typeof m.mem === 'number');
  const memAvg = memKnown.length ? memKnown.reduce((a, m) => a + m.mem, 0) / memKnown.length : 0;

  const providers = data.providers.map(p => {
    const ph = hosts.filter(h => h.providerId === p.id);
    const spend = sum.byProvider.find(x => x.providerId === p.id);
    return {
      ...p,
      hostCount: ph.length,
      onlineCount: ph.filter(h => h.status !== 'offline' && h.status !== 'stopped').length,
      spend: spend ? spend.amount : 0,
      budget: data.budgets[p.id] || 0,
      cpuAvg: ph.length ? ph.filter(h => h.metrics).reduce((a, h) => a + (h.metrics.cpu || 0), 0) / Math.max(1, ph.filter(h => h.metrics).length) : 0
    };
  });

  return {
    ts: new Date().toISOString(),
    settings: data.settings,
    instaboxAccounts: instaboxAccounts(),
    quota: data.quota,
    budgets: data.budgets,
    providers,
    hosts,
    alerts,
    summary: {
      total: hosts.length,
      online,
      stopped: hosts.filter(h => h.status === 'stopped').length,
      offline: hosts.filter(h => h.status === 'offline').length,
      warn: hosts.filter(h => h.status === 'warn').length,
      alerts: alerts.filter(a => !a.historical).length,
      critical: alerts.filter(a => a.level === 'danger' && !a.historical).length,
      cpuAvg: +cpuAvg.toFixed(1),
      memAvg: +memAvg.toFixed(1),
      monthTotal: sum.monthTotal,
      mockMonthTotal: sum.mockMonthTotal,
      todayTotal: sum.todayTotal,
      projected: sum.projected,
      lastMonthTotal: sum.lastMonthTotal,
      budgetTotal: sum.budgetTotal,
      budgetUsedPct: sum.budgetUsedPct,
      gpuHoursWeek: data.quota.kaggle ? data.quota.kaggle.used : 0
    }
  };
}

/* ---------------- 自动探测 ---------------- */
let probing = new Set();

/** AWS 主机的 SSH 旁路参数（可选）：凭据失效时仍能拿到真实负载 */
function awsSshTarget(host) {
  if (!host.sshHost) return null;
  return { host: host.sshHost, user: host.sshUser || 'ubuntu', key: host.sshKey || '', port: host.sshPort || 22 };
}

/**
 * AWS 主机采集：CloudWatch 为主，SSH 直连为备。
 * 为什么要备路：`aws login` 的凭据会过期（且缓存文件曾损坏），
 * 那时 CloudWatch 读不到数据，但机器其实活得好好的 —— 不能让它看起来像失联。
 */
async function probeAwsHost(host) {
  const r = await awsApi.probeAws(host);
  const t = awsSshTarget(host);
  // CloudWatch 只给 CPU / 网络，内存和磁盘在默认监控里根本没有，
  // 所以即使 AWS 侧正常，也补一次 SSH，把 CloudWatch 拿不到的字段填上。
  if (r.ok) {
    if (!t || (r.mem != null && r.disk != null)) return r;
    const s = await probeHost(host, { target: t });
    if (!s.ok) return r;
    return {
      ...s,
      cpu: r.cpu != null ? r.cpu : s.cpu,
      via: 'cloudwatch + ssh',
      cwCpu: r.cpu != null ? r.cpu : null,
      awsNote: null
    };
  }
  if (!t) return r;
  const s = await probeHost(host, { target: t });
  if (!s.ok) return r; // AWS 侧的原因更有解释力，保留它
  return {
    ...s,
    via: r.noHostFault ? 'ssh（AWS 凭据失效旁路）' : 'ssh（CloudWatch 无数据旁路）',
    awsNote: r.error || null
  };
}

function runProbe(host) {
  if (host.mode === 'instabox') return probeInstabox(host);
  if (host.mode === 'aws') return probeAwsHost(host);
  // ssh 模式若显式填了 sshHost，直接按 host/user/key 连，不必先在 ~/.ssh/config 里加别名
  const t = host.mode === 'ssh' ? awsSshTarget(host) : null;
  return probeHost(host, t ? { target: t } : {});
}
async function doProbe(host, { silent = false } = {}) {
  if (probing.has(host.id)) return null;
  probing.add(host.id);
  try {
    let r = await runProbe(host);
    // 单次失败多半是链路抖动（Altare 走 ProxyCommand，换手/握手超时很常见）。
    // 真实主机给第二次机会，避免一次失败就报「失联」造成假告警。
    // 凭据类失败（noHostFault）重试没有意义，直接跳过。
    if (!r.ok && !r.noHostFault && host.mode !== 'mock') {
      await new Promise((res) => setTimeout(res, 1500));
      const second = await runProbe(host);
      if (second.ok) r = second;
    }
    host.lastProbe = r;
    if (r.ok) {
      host.failStreak = 0;
      host.probeBlocked = null;
      // SSH 旁路跑通但 AWS 侧报凭据问题 → 账单一类采集仍停更，单独记一笔
      if (host.mode === 'aws' && r.awsNote && /会话已过期|凭据/.test(r.awsNote)) {
        host.awsAuthIssue = { message: r.awsNote, at: r.at };
      } else if (host.mode === 'aws') {
        host.awsAuthIssue = null;
      }
      sim.applyProbe(host.id, r);
      if (host.status === 'offline') host.status = 'running';
    } else if (r.noHostFault) {
      // 采集通道坏了（如 AWS 凭据过期），不代表主机失联 —— 保持原状态，只记录原因
      host.failStreak = 0;
      host.probeBlocked = { code: r.code || 'CHANNEL', message: r.error || '采集通道异常', at: r.at };
    } else if (host.mode !== 'mock' && store.data.settings.autoProbe) {
      // 手动试连失败不改状态，避免误判；只有开启自动采集后才标记失联，
      // 且要连续 2 轮失败才置为 offline。
      host.failStreak = (host.failStreak || 0) + 1;
      if (host.failStreak >= 2) host.status = 'offline';
    }
    if (!silent) store.save();
    return r;
  } finally {
    probing.delete(host.id);
  }
}

setInterval(() => {
  const data = store.data;
  if (!data.settings.autoProbe) return;
  const interval = (data.settings.probeIntervalSec || 45) * 1000;
  for (const h of data.hosts) {
    if (h.mode !== 'ssh' && h.mode !== 'instabox' && h.mode !== 'aws') continue;
    if (h.mode === 'ssh' && !h.sshAlias) continue;
    if (h.mode === 'instabox' && !h.instaboxName) continue;
    if (!(h.autoProbe || data.settings.autoProbe)) continue;
    const last = h.lastProbe && h.lastProbe.at ? new Date(h.lastProbe.at).getTime() : 0;
    if (Date.now() - last < interval) continue;
    if (probing.size >= 2) break;
    doProbe(h, { silent: true }).catch(() => {});
  }
}, 5000).unref?.();

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = decodeURIComponent(parsed.pathname);

  try {
    if (pathname.startsWith('/api/')) {
      const seg = pathname.split('/').filter(Boolean); // ['api', ...]
      const query = new URL(req.url, 'http://127.0.0.1').searchParams;

      if (req.method === 'GET' && pathname === '/api/state') {
        return json(res, 200, buildState());
      }

      if (req.method === 'GET' && pathname === '/api/billing') {
        return json(res, 200, billingCache());
      }

      if (req.method === 'GET' && seg[1] === 'host' && seg[2]) {
        const h = store.host(seg[2]);
        if (!h) return json(res, 404, { error: '主机不存在' });
        const m = sim.metrics(h.id);
        const sum = billingCache();
        const cost14 = [];
        for (let i = 13; i >= 0; i--) {
          const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
          const amt = store.data.billing.filter(e => e.hostId === h.id && e.date === d).reduce((a, e) => a + e.amount, 0);
          cost14.push({ date: d, amount: +amt.toFixed(3) });
        }
        return json(res, 200, {
          ...hostView(h, m),
          history: m.history, live: m.live, procs: m.procs,
          cost14,
          provider: store.provider(h.providerId),
          incidents: store.data.incidents.filter(x => x.hostId === h.id)
        });
      }

      if (req.method === 'POST' && seg[1] === 'host' && seg[2] && seg[3] === 'probe') {
        const h = store.host(seg[2]);
        if (!h) return json(res, 404, { error: '主机不存在' });
        const r = await doProbe(h);
        return json(res, 200, r);
      }

      if (req.method === 'POST' && seg[1] === 'host' && seg[2] && seg[3] === 'power') {
        const h = store.host(seg[2]);
        if (!h) return json(res, 404, { error: '主机不存在' });
        const body = await readBody(req);
        const action = body.action;
        if (action === 'stop') h.status = 'stopped';
        else if (action === 'start') { h.status = 'running'; }
        else return json(res, 400, { error: '未知操作' });
        store.save();
        return json(res, 200, { ok: true, status: h.status, simulated: h.mode === 'mock' });
      }

      if (req.method === 'POST' && pathname === '/api/hosts') {
        const body = await readBody(req);
        if (!body.name || !body.providerId) return json(res, 400, { error: '缺少名称或服务商' });
        if (!store.provider(body.providerId)) return json(res, 400, { error: '服务商不存在' });
        const h = store.addHost(body);
        sim.create(h);
        return json(res, 200, hostView(h, sim.metrics(h.id)));
      }

      if ((req.method === 'PATCH' || req.method === 'PUT') && seg[1] === 'hosts' && seg[2]) {
        const body = await readBody(req);
        const h = store.updateHost(seg[2], body);
        if (!h) return json(res, 404, { error: '主机不存在' });
        return json(res, 200, hostView(h, sim.metrics(h.id)));
      }

      if (req.method === 'DELETE' && seg[1] === 'hosts' && seg[2]) {
        const ok = store.removeHost(seg[2]);
        if (ok) sim.remove(seg[2]);
        return json(res, ok ? 200 : 404, { ok });
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readBody(req);
        Object.assign(store.data.settings, body);
        store.save();
        return json(res, 200, store.data.settings);
      }

      if (req.method === 'POST' && pathname === '/api/budgets') {
        const body = await readBody(req);
        for (const [k, v] of Object.entries(body)) {
          if (store.provider(k)) store.data.budgets[k] = Math.max(0, Number(v) || 0);
        }
        store.save();
        return json(res, 200, store.data.budgets);
      }

      // 导出当前数据（安全动作，替代原来的「重置」按钮）
      if (req.method === 'GET' && pathname === '/api/backup') {
        const body = JSON.stringify(store.data, null, 2);
        const ts = new Date().toISOString().replace(/[:]/g, '').slice(0, 15);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="cloudops-store-${ts}.json"`,
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(body)
        });
        return res.end(body);
      }

      // 危险操作：默认禁用。会清空全部真实主机与账单，且无法撤销。
      // 确需重置时：以 CLOUDOPS_ALLOW_RESET=1 启动服务（会自动先备份一份）
      if (req.method === 'POST' && pathname === '/api/reset') {
        if (process.env.CLOUDOPS_ALLOW_RESET !== '1') {
          return json(res, 403, {
            ok: false,
            disabled: true,
            error: '重置接口已禁用',
            hint: '该操作会抹掉全部主机与账单，不可撤销。如确需重置，请先设置 CLOUDOPS_ALLOW_RESET=1 重启服务（会自动备份到 data/store.json.bak.*）。'
          });
        }
        const bak = store.backup('bak');
        store.reset();
        sim.state.clear();
        sim.init();
        return json(res, 200, { ok: true, backup: bak });
      }

      if (req.method === 'GET' && pathname === '/api/aws/status') {
        const profile = query.get('profile') || '';
        try {
          const st = await awsApi.status(profile);
          return json(res, 200, st);
        } catch (e) { return json(res, 200, { cli: false, auth: false, error: e.message }); }
      }

      if (req.method === 'GET' && pathname === '/api/aws/instances') {
        const profile = query.get('profile') || '';
        const region = query.get('region') || '';
        if (!region) return json(res, 400, { error: '请指定 region' });
        try {
          const list = await awsApi.listInstances(region, profile);
          return json(res, 200, { region, instances: list });
        } catch (e) { return json(res, 200, { region, instances: [], error: e.message }); }
      }

      if (req.method === 'POST' && pathname === '/api/aws/import') {
        let body;
        try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
        const profile = (body && body.profile) || '';
        const region = (body && body.region) || '';
        const only = body && Array.isArray(body.instanceIds) && body.instanceIds.length ? new Set(body.instanceIds) : null;
        if (!region) return json(res, 400, { error: '请指定 region' });
        try {
          const found = await awsApi.listInstances(region, profile);
          const created = [], updated = [];
          for (const inst of found) {
            if (only && !only.has(inst.instanceId)) continue;
            const existing = store.data.hosts.find((h) => h.awsInstanceId === inst.instanceId);
            let specs = { vcpu: 1, ramGB: 1, diskGB: 10, gpu: '' };
            try { specs = await awsApi.instanceSpecs(inst.type, region); } catch (_) { /* 规格取不到就退回默认 */ }
            // 磁盘容量取实例真实挂载的 EBS 总和，取不到才用实例存储或默认值
            let ebsGB = null;
            try { ebsGB = await awsApi.volumeSizeGB(inst.instanceId, region, profile); } catch (_) { /* 无权限就跳过 */ }
            const diskGB = specs.diskGB || ebsGB || 8;
            const status = inst.state === 'running' ? 'running' : inst.state === 'stopped' ? 'stopped' : 'offline';
            if (existing) {
              existing.name = inst.name || existing.name;
              existing.region = inst.az || region;
              existing.ip = inst.publicIp || '—';
              existing.status = status;
              existing.specs = { ...existing.specs, vcpu: specs.vcpu || existing.specs.vcpu, ramGB: specs.ramGB || existing.specs.ramGB, diskGB, gpu: specs.gpu || '' };
              existing.awsRegion = region;
              existing.awsProfile = profile;
              existing.awsInstanceId = inst.instanceId;
              existing.mode = 'aws';
              updated.push(existing.id);
            } else {
              const h = store.addHost({
                providerId: 'aws',
                name: inst.name,
                region: inst.az || region,
                ip: inst.publicIp || '—',
                mode: 'aws',
                awsInstanceId: inst.instanceId,
                awsRegion: region,
                awsProfile: profile,
                role: inst.type,
                vcpu: specs.vcpu, ramGB: specs.ramGB, diskGB, gpu: specs.gpu || '',
                costPerHour: 0,
                tags: ['EC2', inst.type, inst.state].join(','),
                note: '由 AWS API 自动导入：' + inst.instanceId + '；成本以「账单 → AWS 真实账单」为准'
              });
              sim.add(h);
              created.push(h.id);
            }
          }
          let removedMock = 0;
          if (body && body.replaceMock) {
            const junk = store.data.hosts.filter((h) => h.providerId === 'aws' && h.mode === 'mock');
            for (const h of junk) { store.removeHost(h.id); sim.remove(h.id); removedMock += 1; }
          }
          store.save();
          store.invalidateBilling && store.invalidateBilling();
          return json(res, 200, { ok: true, created: created.length, updated: updated.length, removedMock, region, profile });
        } catch (e) { return json(res, 500, { error: e.message }); }
      }

      if (req.method === 'GET' && pathname === '/api/aws/billing') {
        const profile = query.get('profile') || '';
        const force = query.get('force') === '1';
        try {
          // 账单类接口单次约 20s（6 次 Cost Explorer 串行），而 AWS 费用数据本身有几小时延迟，
          // 所以缓存 10 分钟；只有用户点「刷新」或超过 TTL 才真正回源。
          const hit = awsBillCache.get(profile);
          if (!force && hit && Date.now() - hit.at < AWS_BILL_TTL_MS) {
            return json(res, 200, { ...hit.data, cached: true, cacheAgeSec: Math.round((Date.now() - hit.at) / 1000) });
          }
          const c = await awsApi.costs(profile);
          if (!c.error) awsBillCache.set(profile, { data: c, at: Date.now() });
          return json(res, 200, c);
        } catch (e) { return json(res, 200, { error: e.message }); }
      }

      if (req.method === 'GET' && pathname === '/api/kaggle/overview') {
        const force = query.get('force') === '1';
        try {
          // CLI 每条命令都要起一次 python 进程，全量约 8s；配额一小时才变一次，缓存 5 分钟足够
          const hit = kaggleCache;
          if (!force && hit && Date.now() - hit.at < KAGGLE_TTL_MS) {
            return json(res, 200, { ...hit.data, cached: true, cacheAgeSec: Math.round((Date.now() - hit.at) / 1000) });
          }
          const o = await kaggleApi.overview();
          if (o.ok) { kaggleCache = { data: o, at: Date.now() }; syncKaggleQuota(o); }
          return json(res, 200, o);
        } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
      }

      if (req.method === 'GET' && pathname === '/api/colab/overview') {
        const force = query.get('force') === '1';
        try {
          const hit = colabCache;
          const ttl = hit && hit.data.ok ? COLAB_TTL_OK_MS : COLAB_TTL_FAIL_MS;
          if (!force && hit && Date.now() - hit.at < ttl) {
            return json(res, 200, { ...hit.data, cached: true, cacheAgeSec: Math.round((Date.now() - hit.at) / 1000) });
          }
          const o = await colabApi.overview();
          colabCache = { data: o, at: Date.now() };
          return json(res, 200, o);
        } catch (e) {
          return json(res, 200, { ok: false, code: 'THROWN', error: e.message });
        }
      }

      if (req.method === 'GET' && pathname === '/api/runpod/overview') {
        const force = query.get('force') === '1';
        try {
          const hit = runpodCache;
          if (!force && hit && Date.now() - hit.at < RUNPOD_TTL_MS) {
            return json(res, 200, { ...hit.data, cached: true, cacheAgeSec: Math.round((Date.now() - hit.at) / 1000) });
          }
          const o = await runpodApi.overview();
          runpodCache = { data: o, at: Date.now() };
          return json(res, 200, o);
        } catch (e) {
          return json(res, 200, { ok: false, code: 'THROWN', error: e.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/runpod/key') {
        try {
          const body = await readBody(req);
          const p = runpodApi.saveKey(body.key);
          runpodCache = null;
          const o = await runpodApi.overview();
          return json(res, 200, { saved: p, ...o });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }

      if (req.method === 'GET' && pathname === '/api/instabox/accounts') {
        return json(res, 200, { accounts: instaboxAccounts() });
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        return json(res, 200, { ok: true, ssh: require('./lib/probe').sshAliasConfigured('github.com'), ts: Date.now() });
      }

      return json(res, 404, { error: '接口不存在' });
    }

    // ---- 静态文件 ----
    let filePath = path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname);
    if (!filePath.startsWith(PUBLIC)) return json(res, 403, { error: 'forbidden' });
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(PUBLIC, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    const content = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'   // 本地工具，改完立即生效比省这点带宽重要
    });
    res.end(content);
  } catch (e) {
    console.error('[server]', e);
    if (!res.headersSent) json(res, 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  云控台 CloudDeck 已启动`);
  console.log(`  → http://${HOST}:${PORT}`);
  console.log(`  数据文件: ${path.join(__dirname, 'data', 'store.json')}`);
  console.log(`  主机数: ${store.hosts().length} · 服务商: ${store.data.providers.length}\n`);

  // 启动自愈：真实主机（ssh / instabox / aws）如果手上没有 15 分钟内的新鲜样本，
  // 立刻补采一次，避免面板重启后把模拟曲线当成真实数据展示。
  const real = store.hosts().filter((h) => h.mode === 'ssh' || h.mode === 'instabox' || h.mode === 'aws');
  let i = 0;
  const kick = () => {
    if (i >= real.length) { store.save(); return; }
    const h = real[i++];
    const fresh = h.lastProbe && h.lastProbe.ok && h.lastProbe.at
      && Date.now() - new Date(h.lastProbe.at).getTime() < 15 * 60000;
    if (fresh) return kick();
    console.log(`  [boot] 补采 ${h.name}`);
    doProbe(h, { silent: true }).catch(() => {}).finally(() => setTimeout(kick, 800));
  };
  setTimeout(kick, 1500);

  // 同时把 Kaggle 真实配额同步一次，避免启动后告警规则/免费额度面板还读旧的模拟配额
  setTimeout(() => {
    kaggleApi.quotas()
      .then((quotas) => syncKaggleQuota({ quotas }))
      .catch(() => {});
  }, 2500);
});
