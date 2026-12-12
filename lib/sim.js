'use strict';
/* 指标引擎：对没有接真实采集的主机做「拟真」模拟；对 SSH 主机接收真实样本后
   同一条曲线里继续沿用真实值作为基线。                                         */
const { mulberry32 } = require('./seed');

const PROC_SETS = {
  web: [['nginx', 12], ['node', 22], ['systemd-journald', 3], ['sshd', 1], ['cloud-init', 1]],
  api: [['node', 46], ['postgres', 14], ['redis-server', 6], ['sshd', 1], ['nginx', 4]],
  batch: [['python3', 55], ['ffmpeg', 18], ['sshd', 1], ['cron', 1]],
  proxy: [['sing-box', 9], ['cloudflared', 4], ['sshd', 1], ['systemd', 1]],
  gpu: [['python3', 62], ['jupyter', 8], ['nv-hostengine', 2], ['sshd', 1]],
  app: [['node', 31], ['pm2', 3], ['sshd', 1], ['dockerd', 5]],
  script: [['python3', 18], ['cron', 1], ['sshd', 1]],
  backup: [['restic', 7], ['sshd', 1], ['systemd', 1]]
};

function profileOf(host) {
  const r = host.role || '';
  let kind = 'app';
  if (/Web|前端/i.test(r)) kind = 'web';
  else if (/API|网关/i.test(r)) kind = 'api';
  else if (/批处理|Batch/i.test(r)) kind = 'batch';
  else if (/代理/i.test(r)) kind = 'proxy';
  else if (/训练|推理|GPU|Agent|模型/i.test(r)) kind = 'gpu';
  else if (/脚本|自动/i.test(r)) kind = 'script';
  else if (/备份/i.test(r)) kind = 'backup';
  else if (/数据|EDA/i.test(r)) kind = 'batch';
  const stage = Math.min(1, (host.specs.vcpu || 2) / 8);
  const base = { web: 26, api: 38, batch: 62, proxy: 8, gpu: 70, app: 31, script: 14, backup: 9 }[kind];
  return {
    kind,
    cpuBase: base * (0.7 + stage * 0.5),
    memBase: { web: 42, api: 58, batch: 71, proxy: 24, gpu: 78, app: 46, script: 30, backup: 35 }[kind],
    diskBase: Math.min(92, 18 + (host.specs.diskGB || 20) * 0.12 + (host.tags || []).length * 7),
    procs: PROC_SETS[kind] || PROC_SETS.app
  };
}

class Simulator {
  constructor(store) {
    this.store = store;
    this.state = new Map();
    this.clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    this.init();
    this.timer = setInterval(() => this.tick(), 3000);
    this.timer.unref?.();
  }

  init() {
    for (const host of this.store.hosts()) this.create(host);
  }

  /** 新导入的主机单独建状态，不必重建全部 */
  add(host) { this.create(host); }

  create(host) {
    const p = profileOf(host);
    const seed = [...host.id].reduce((a, c) => a + c.charCodeAt(0), 7);
    const rnd = mulberry32(seed * 977);
    const stopped = host.status === 'stopped';
    const st = {
      ...p,
      rnd,
      cpu: stopped ? 0 : this.clamp(p.cpuBase + (rnd() - 0.5) * 10, 1, 92),
      mem: stopped ? 0 : this.clamp(p.memBase + (rnd() - 0.5) * 8, 8, 88),
      disk: p.diskBase,
      netIn: host.providerId === 'altare' || /代理/.test(host.role || '') ? 120 + rnd() * 900 : 20 + rnd() * 200,
      netOut: 40 + rnd() * 300,
      uptimeBase: Math.floor(rnd() * 26 * 86400) + 3600,
      startedAt: Date.now(),
      source: 'sim',
      load: 0.2,
      live: [],
      prevNet: null
    };
    // 24h 历史（15 分钟粒度 = 96 点）
    st.history = [];
    const hourNow = new Date().getHours();
    for (let i = 95; i >= 0; i--) {
      const t = Date.now() - i * 15 * 60000;
      const h = (hourNow - i / 4 + 96) % 24;
      const diurnal = 0.72 + 0.42 * Math.sin(((h - 8) / 24) * Math.PI * 2) + (h > 1 && h < 6 ? -0.18 : 0);
      const cpu = stopped ? 0 : this.clamp(st.cpuBase * diurnal + (rnd() - 0.5) * 9, 1, 96);
      const mem = stopped ? 0 : this.clamp(st.memBase * (0.9 + 0.12 * diurnal) + (rnd() - 0.5) * 5, 6, 94);
      st.history.push({ t, cpu: +cpu.toFixed(1), mem: +mem.toFixed(1) });
    }
    for (let i = 59; i >= 0; i--) {
      const point = st.history[95 - Math.min(95, Math.floor(i / 15))] || st.history[95];
      st.live.push({ t: Date.now() - i * 5000, cpu: point.cpu, mem: point.mem });
    }
    // 服务重启后沿用 15 分钟内的真实采集样本，避免「SSH 主机又变回模拟数据」
    const lp = host.lastProbe;
    if (lp && lp.ok && lp.at && Date.now() - new Date(lp.at).getTime() < 15 * 60000) {
      const src = lp.via === 'instabox-cli' ? 'instabox'
        : lp.via === 'aws-cloudwatch' ? 'aws' : 'ssh';
      if (src === 'aws') {
        st.unknownMem = lp.mem == null;
        st.unknownDisk = lp.disk == null;
      }
      if (typeof lp.cpu === 'number') { st.cpu = lp.cpu; st.probeCpu = lp.cpu; }
      if (typeof lp.mem === 'number') { st.mem = lp.mem; st.probeMem = lp.mem; }
      if (typeof lp.disk === 'number') { st.disk = lp.disk; st.probeDisk = lp.disk; }
      if (typeof lp.netIn === 'number') { st.netIn = lp.netIn; st.probeNetIn = lp.netIn; }
      if (typeof lp.netOut === 'number') { st.netOut = lp.netOut; st.probeNetOut = lp.netOut; }
      if (typeof lp.load === 'number') { st.load = lp.load; st.probeLoad = lp.load; }
      st.source = src;
      // 只有真实样本，不保留重启前生成的模拟历史点
      st.live = [{ t: Date.now(), cpu: +st.cpu.toFixed(1), mem: st.unknownMem ? null : +st.mem.toFixed(1) }];
      st.history = [];
    }
    this.state.set(host.id, st);
  }

  remove(id) { this.state.delete(id); }

  tick() {
    const now = Date.now();
    for (const host of this.store.hosts()) {
      let st = this.state.get(host.id);
      if (!st) { this.create(host); st = this.state.get(host.id); }
      const stopped = host.status === 'stopped' || host.status === 'offline';
      if (stopped) {
        st.cpu = 0; st.mem = 0; st.netIn = 0; st.netOut = 0;
      } else if (st.source === 'sim') {
        const drift = (st.rnd() - 0.5) * 4.5;
        st.cpu = this.clamp(st.cpu + (st.cpuBase - st.cpu) * 0.12 + drift, 1.2, 97);
        if (!st.unknownMem) st.mem = this.clamp(st.mem + (st.memBase - st.mem) * 0.05 + (st.rnd() - 0.5) * 1.6, 5, 95);
        const busy = st.cpu / 100;
        st.netIn = this.clamp(st.netIn * 0.85 + (30 + busy * 1600) * (0.4 + st.rnd()), 1, 60000);
        st.netOut = this.clamp(st.netOut * 0.85 + (15 + busy * 900) * (0.4 + st.rnd()), 1, 40000);
        st.load = +(st.cpu / 100 * (host.specs.vcpu || 1) * (0.8 + st.rnd() * 0.5)).toFixed(2);
        if (host.status === 'idle') { st.cpu = this.clamp(st.cpu * 0.55, 0.8, 40); st.mem = this.clamp(st.mem * 0.9, 5, 70); }
        if (!st.unknownDisk && st.rnd() > 0.96) st.disk = this.clamp(st.disk + st.rnd() * 0.08, 5, 96);
      } else {
        // 真实采集源（ssh / instabox / aws）：不随机游走，只贴着最近一次真实样本小幅抖动；
        // 拿不到的指标（如 CloudWatch 的内存/磁盘）保持 null，不编造。
        const pc = typeof st.probeCpu === 'number' ? st.probeCpu : st.cpu;
        st.cpu = this.clamp(pc + (st.rnd() - 0.5) * 0.8, 0, 100);
        if (!st.unknownMem && typeof st.probeMem === 'number') {
          st.mem = this.clamp(st.probeMem + (st.rnd() - 0.5) * 0.5, 0, 100);
        }
        if (typeof st.probeNetIn === 'number') st.netIn = Math.max(0, st.probeNetIn * (0.86 + st.rnd() * 0.28));
        if (typeof st.probeNetOut === 'number') st.netOut = Math.max(0, st.probeNetOut * (0.86 + st.rnd() * 0.28));
        if (typeof st.probeLoad === 'number') st.load = +(st.probeLoad + (st.rnd() - 0.5) * 0.04).toFixed(2);
      }
      st.live.push({ t: now, cpu: +st.cpu.toFixed(1), mem: st.unknownMem ? null : +st.mem.toFixed(1) });
      if (st.live.length > 120) st.live.shift();
    }
  }

  /** 接收真实探测样本 */
  applyProbe(hostId, probe) {
    const st = this.state.get(hostId);
    if (!st || !probe || !probe.ok) return;
    // 第一次拿到真实样本时丢掉之前的模拟曲线，避免真假混在一条线上
    const src = probe.via === 'instabox-cli' ? 'instabox'
      : probe.via === 'aws-cloudwatch' ? 'aws' : 'ssh';
    if (probe.via === 'aws-cloudwatch') {
      st.unknownMem = probe.mem == null;
      st.unknownDisk = probe.disk == null;
    } else {
      st.unknownMem = false;
      st.unknownDisk = false;
    }
    if (st.source !== src) {
      // 切到真实采集源：丢掉之前生成的模拟曲线，24h 历史也一并清空，
      // 否则画出来的「历史」其实是模拟器编的，会误导。
      st.live = [];
      st.history = [];
    }
    if (typeof probe.cpu === 'number') { st.cpu = probe.cpu; st.probeCpu = probe.cpu; }
    if (typeof probe.mem === 'number') { st.mem = probe.mem; st.probeMem = probe.mem; }
    if (typeof probe.disk === 'number') { st.disk = probe.disk; st.probeDisk = probe.disk; }
    if (typeof probe.netIn === 'number') { st.netIn = probe.netIn; st.probeNetIn = probe.netIn; }
    if (typeof probe.netOut === 'number') { st.netOut = probe.netOut; st.probeNetOut = probe.netOut; }
    if (typeof probe.load === 'number') { st.load = probe.load; st.probeLoad = probe.load; }
    st.source = src;
    st.live.push({ t: Date.now(), cpu: +st.cpu.toFixed(1), mem: st.unknownMem ? null : +st.mem.toFixed(1) });
    if (st.live.length > 120) st.live.shift();
    // 真实样本同时进 24h 历史（15 分钟一个点）
    const lastH = st.history[st.history.length - 1];
    if (!lastH || Date.now() - lastH.t >= 15 * 60000) {
      st.history.push({ t: Date.now(), cpu: +st.cpu.toFixed(1), mem: st.unknownMem ? null : +st.mem.toFixed(1) });
      if (st.history.length > 96) st.history.shift();
    }
  }

  metrics(hostId) {
    const host = this.store.host(hostId);
    const st = this.state.get(hostId);
    if (!host || !st) return null;
    const totalGB = host.specs.diskGB || 20;
    const stopped = host.status === 'stopped' || host.status === 'offline';
    const procs = st.procs.map(([name, base]) => {
      const jitter = (st.rnd() - 0.5) * 3;
      return {
        name,
        cpu: stopped ? 0 : +Math.max(0, base * (st.cpu / Math.max(20, st.cpuBase)) * 0.55 + jitter).toFixed(1),
        mem: stopped ? 0 : +Math.max(0, (base / 100) * st.mem * 0.9).toFixed(1)
      };
    }).sort((a, b) => b.cpu - a.cpu);

    return {
      cpu: +st.cpu.toFixed(1),
      mem: st.unknownMem ? null : +st.mem.toFixed(1),
      disk: st.unknownDisk ? null : +st.disk.toFixed(1),
      netIn: +st.netIn.toFixed(1),
      netOut: +st.netOut.toFixed(1),
      load: st.load,
      uptime: stopped ? 0 : Math.floor((Date.now() - st.startedAt) / 1000) + st.uptimeBase,
      diskTotalGB: totalGB,
      diskUsedGB: st.unknownDisk ? null : +(totalGB * st.disk / 100).toFixed(1),
      procs,
      source: st.source,
      history: st.history,
      live: st.live.slice(-60)
    };
  }

  snapshot() {
    const map = new Map();
    for (const h of this.store.hosts()) map.set(h.id, this.metrics(h.id));
    return map;
  }
}

module.exports = { Simulator, profileOf };
