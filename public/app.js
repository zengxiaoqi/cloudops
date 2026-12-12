'use strict';
/* CloudDeck 前端：零框架，原生 DOM + 手写 SVG 图表 */

const PAL = { blue: '#4c8dff', green: '#2fd8a0', amber: '#ffb020', red: '#ff5f6d', violet: '#9b7bff', dim: '#5a6780', cyan: '#37c9e8' };
const STATUS = {
  running: { label: '运行中', cls: 'running' },
  idle: { label: '空闲', cls: 'idle' },
  warn: { label: '告警', cls: 'warn' },
  stopped: { label: '已停机', cls: 'stopped' },
  offline: { label: '失联', cls: 'offline' }
};

/** 状态标签：采集通道受阻时额外标一个「采集受限」，避免让凭据过期看起来像主机挂了 */
function statusChip(h) {
  const s = STATUS[h.status] || STATUS.offline;
  const blocked = h.probeBlocked && h.status !== 'stopped' && h.status !== 'offline'
    ? `<span class="tag" style="margin-left:5px;color:#ffb020;border-color:#ffb02055" title="${esc(h.probeBlocked.message || '')}">采集受限</span>`
    : '';
  return `<span class="status ${s.cls}"><i></i>${s.label}</span>${blocked}`;
}
const S = {
  view: 'overview',
  state: null,
  billing: null,
  awsBill: null,
  kaggle: null,
  colab: null,
  runpod: null,
  runpodKeyDraft: '',
  filter: { status: 'all', source: 'all', provider: 'all', q: '' },
  alertFilter: 'all',
  drawerId: null,
  drawerData: null,
  pollTimer: null,
  drawerTimer: null,
  loading: false
};

/* ---------------- 工具 ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const pad2 = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, d = 2) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const cny = (n) => '¥' + Math.round(Number(n || 0) * 7.12).toLocaleString('en-US');
const pct = (n) => (n == null ? '—' : Number(n).toFixed(0) + '%');
const ico = (name, cls = '') => `<svg class="ico ${cls}"><use href="#i-${name}"/></svg>`;

function hhmm(t) { const d = new Date(t); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
function md(t) { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; }
function fmtUptime(sec) {
  if (!sec) return '—';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  return `${m}分`;
}
function fmtAgo(iso) {
  if (!iso) return '';
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}
const prov = (id) => (S.state ? S.state.providers.find((p) => p.id === id) : null) || { short: '?', color: '#888', name: id, kind: 'generic' };
const meterCls = (v, warnAt = 75, redAt = 88) => (v >= redAt ? 'red' : v >= warnAt ? 'amber' : 'green');
/** 配额刷新时间 → "6 小时后重置" */
function fmtReset(iso) {
  if (!iso) return '刷新时间未知';
  const ms = new Date(iso).getTime() - Date.now();
  if (!isFinite(ms)) return '刷新时间未知';
  if (ms <= 0) return '已重置';
  if (ms < 3600000) return `${Math.round(ms / 60000)} 分钟后重置`;
  if (ms < 172800000) return `${Math.round(ms / 3600000)} 小时后重置`;
  return `${Math.round(ms / 86400000)} 天后重置`;
}

function meter(label, value, unit = '%', warnAt = 75, redAt = 88) {
  if (value === null || value === undefined) {
    return `<div class="meter-cell">
    <span><em style="font-style:normal;color:var(--muted)">${label}</em><b style="color:var(--dim)" title="该平台没有提供这项指标">—</b></span>
    <div class="meter"><b style="width:0"></b></div>
  </div>`;
  }
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  return `<div class="meter-cell">
    <span><em style="font-style:normal;color:var(--muted)">${label}</em><b>${v.toFixed(0)}${unit}</b></span>
    <div class="meter ${meterCls(v, warnAt, redAt)}"><b style="width:${v}%"></b></div>
  </div>`;
}

/* ---------------- 图表 ---------------- */
let uid = 0;
function realSrc(v) { return v === 'ssh' || v === 'instabox' || v === 'aws'; }

const MODE_LABEL = { ssh: 'SSH 采集', instabox: 'InstaBox CLI', aws: 'AWS API', mock: '模拟数据' };
function modeLabel(h) { return MODE_LABEL[h.mode] || '模拟数据'; }
function isMock(h) { return h.mode === 'mock'; }
function mockBadge(h) {
  return isMock(h)
    ? '<span class="badge-mock" title="这台主机的指标是生成的演示数据，尚未接入真实采集">模拟</span>'
    : '';
}

function sparkSVG(values, { w = 160, h = 34, color = PAL.blue, fill = true, min = 0, max = 100, auto = false, dash = false } = {}) {
  if (!values || values.length < 2) return `<div style="height:${h}px"></div>`;
  const id = 'sg' + ++uid;
  const n = values.length;
  if (auto) {
    const mn = Math.min(...values), mx = Math.max(...values);
    const padv = Math.max(1.5, (mx - mn) * 0.3);
    min = Math.max(0, mn - padv);
    max = mx + padv;
  }
  const span = Math.max(1, max - min);
  const x = (i) => (i / (n - 1)) * w;
  const y = (v) => h - ((Math.max(min, Math.min(max, v)) - min) / span) * (h - 4) - 2;
  let d = `M${x(0).toFixed(1)} ${y(values[0]).toFixed(1)}`;
  for (let i = 1; i < n; i++) d += `L${x(i).toFixed(1)} ${y(values[i]).toFixed(1)}`;
  const area = `${d}L${w} ${h}L0 ${h}Z`;
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="width:100%;height:${h}px;display:block;overflow:visible">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${color}" stop-opacity=".26"/><stop offset="1" stop-color="${color}" stop-opacity="0"/>
    </linearGradient></defs>
    ${fill ? `<path d="${area}" fill="url(#${id})"/>` : ''}
    <path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"${dash ? ' stroke-dasharray="3 3"' : ''}/>
  </svg>`;
}

function lineChart(container, series, opts = {}) {
  if (!container) return;
  container.replaceChildren();
  const width = Math.max(260, container.clientWidth || 480);
  const height = opts.height || 150;
  const pad = { l: 34, r: 10, t: 10, b: 18 };
  const iw = width - pad.l - pad.r, ih = height - pad.t - pad.b;
  const pts = series[0] ? series[0].data : [];
  const n = pts.length;
  if (n < 2) { container.innerHTML = '<div class="empty">暂无数据</div>'; return; }
  const allVals = series.flatMap((s) => s.data.map((p) => p.v));
  const yMax = opts.yMax || Math.max(10, Math.ceil(Math.max(...allVals) / 10) * 10);
  const yMin = opts.yMin || 0;
  const x = (i) => pad.l + (i / (n - 1)) * iw;
  const y = (v) => pad.t + ih - ((v - yMin) / (yMax - yMin)) * ih;

  let grid = '';
  for (let g = 0; g <= 4; g++) {
    const v = yMin + ((yMax - yMin) / 4) * g;
    const yy = y(v).toFixed(1);
    const lab = Number.isInteger(v) || Math.abs(v) >= 10 ? Math.round(v) : v.toFixed(1);
    grid += `<line x1="${pad.l}" y1="${yy}" x2="${width - pad.r}" y2="${yy}" stroke="rgba(255,255,255,.055)" stroke-width="1"/>`;
    grid += `<text x="${pad.l - 8}" y="${(+yy + 3.5).toFixed(1)}" text-anchor="end" font-size="9.5" fill="#5a6780">${lab}</text>`;
  }

  const defs = [], paths = [], dots = [];
  series.forEach((s, si) => {
    const gid = `lg${++uid}`;
    let d = `M${x(0).toFixed(1)} ${y(s.data[0].v).toFixed(1)}`;
    for (let i = 1; i < s.data.length; i++) d += `L${x(i).toFixed(1)} ${y(s.data[i].v).toFixed(1)}`;
    if (s.area !== false) {
      defs.push(`<linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${s.color}" stop-opacity=".22"/><stop offset="1" stop-color="${s.color}" stop-opacity="0"/></linearGradient>`);
      paths.push(`<path d="${d}L${x(n - 1).toFixed(1)} ${(pad.t + ih).toFixed(1)}L${x(0).toFixed(1)} ${(pad.t + ih).toFixed(1)}Z" fill="url(#${gid})"/>`);
    }
    paths.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`);
    dots.push(`<circle class="hdot" data-s="${si}" r="3" cx="0" cy="0" fill="${s.color}" stroke="#0a1120" stroke-width="1.5" opacity="0"/>`);
  });

  const xText = (t) => (opts.dateAxis ? `${new Date(t).getMonth() + 1}/${new Date(t).getDate()}` : hhmm(t));
  const xIdx = n >= 3 ? [0, Math.floor(n / 2), n - 1] : n === 2 ? [0, 1] : [0];
  const xLabels = xIdx.map((i) => {
    const t = pts[i] && pts[i].t;
    return `<text x="${x(i).toFixed(1)}" y="${height - 4}" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}" font-size="9.5" fill="#5a6780">${xText(t)}</text>`;
  }).join('');

  container.insertAdjacentHTML('beforeend', `<svg width="${width}" height="${height}" style="display:block;overflow:visible">
    <defs>${defs.join('')}</defs>
    ${grid}
    <line class="vline" x1="0" y1="${pad.t}" x2="0" y2="${pad.t + ih}" stroke="rgba(255,255,255,.22)" stroke-width="1" stroke-dasharray="3 3" opacity="0"/>
    ${paths.join('')}
    ${dots.join('')}
    ${xLabels}
    <rect class="hover" x="${pad.l}" y="${pad.t}" width="${iw}" height="${ih}" fill="transparent" style="cursor:crosshair"/>
  </svg>`);

  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  container.appendChild(tip);

  const svg = container.querySelector('svg');
  const vline = svg.querySelector('.vline');
  const hoverDots = svg.querySelectorAll('.hdot');
  const rect = svg.querySelector('.hover');
  rect.addEventListener('mousemove', (e) => {
    const box = svg.getBoundingClientRect();
    const px = (e.clientX - box.left) * (width / box.width);
    let idx = Math.round(((px - pad.l) / iw) * (n - 1));
    idx = Math.max(0, Math.min(n - 1, idx));
    const xx = x(idx);
    vline.setAttribute('x1', xx); vline.setAttribute('x2', xx); vline.setAttribute('opacity', '1');
    hoverDots.forEach((dot, si) => {
      const s = series[si];
      const v = s.data[idx] ? s.data[idx].v : 0;
      dot.setAttribute('cx', xx); dot.setAttribute('cy', y(v)); dot.setAttribute('opacity', '1');
    });
    const t = pts[idx].t;
    const isToday = new Date(t).toDateString() === new Date().toDateString();
    const stamp = opts.dateAxis ? xText(t) : isToday ? hhmm(t) : md(t) + ' ' + hhmm(t);
    tip.innerHTML = `<div style="color:#7f8da6;font-size:10px;margin-bottom:2px">${stamp}</div>` +
      series.map((s) => `<div style="display:flex;gap:8px;justify-content:space-between"><span style="color:${s.color}">${s.name}</span><b>${(s.data[idx] ? s.data[idx].v : 0).toFixed(1)}${opts.unit || '%'}</b></div>`).join('');
    tip.classList.add('show');
    const tx = Math.min(container.clientWidth - tip.offsetWidth - 6, Math.max(4, (xx / width) * container.clientWidth + 12));
    tip.style.left = tx + 'px';
    tip.style.top = '6px';
  });
  rect.addEventListener('mouseleave', () => {
    tip.classList.remove('show');
    vline.setAttribute('opacity', '0');
    hoverDots.forEach((d) => d.setAttribute('opacity', '0'));
  });
}

function donutSVG(items, size = 148, thickness = 15) {
  const total = items.reduce((a, b) => a + b.amount, 0) || 1;
  const r = (size - thickness) / 2;
  const c = size / 2;
  const circ = 2 * Math.PI * r;
  let offset = 0;
  const segs = items.map((it) => {
    const frac = it.amount / total;
    const len = frac * circ;
    const el = `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${it.color}" stroke-width="${thickness}"
      stroke-dasharray="${Math.max(0, len - 2)} ${circ - Math.max(0, len - 2)}" stroke-dashoffset="${-offset}"
      stroke-linecap="butt" transform="rotate(-90 ${c} ${c})" opacity="${frac < 0.012 ? 0 : 1}"/>`;
    offset += len;
    return el;
  }).join('');
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="rgba(255,255,255,.05)" stroke-width="${thickness}"/>
    ${segs}
    <text x="${c}" y="${c - 2}" text-anchor="middle" font-size="19" font-weight="600" fill="#e9eefb">${money(total, 0)}</text>
    <text x="${c}" y="${c + 15}" text-anchor="middle" font-size="9.5" fill="#7f8da6">本月合计</text>
  </svg>`;
}

/* ---------------- 数据 ---------------- */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '请求失败');
  return data;
}

function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show ' + type;
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.className = 'toast ' + type), 3000);
}

/* ---------------- 骨架（导航 / 标题） ---------------- */
function renderChrome() {
  const st = S.state;
  if (!st) return;
  $('#nav-host-count').textContent = st.summary.total;
  $('#nav-alert-count').textContent = st.alerts.filter((a) => !a.historical && a.level !== 'ok').length || '';
  $('#provider-nav').innerHTML = st.providers.map((p) => `
    <button class="provider-chip ${S.filter.provider === p.id ? 'active' : ''}" data-provider="${p.id}">
      <i class="dot" style="background:${p.color}"></i>${esc(p.short)}<span class="num">${p.hostCount}</span>
    </button>`).join('');
}

const TITLES = {
  overview: ['总览', '全部云服务商 · 实时资源与成本'],
  hosts: ['云主机', '按服务商、状态管理所有实例'],
  billing: ['账单分析', '成本构成、每日趋势与预算执行'],
  alerts: ['告警中心', '资源水位、连通性与预算告警'],
  settings: ['设置', '采集方式、预算与数据']
};

function setView(view, { fromHash = false } = {}) {
  S.view = view;
  const [t, sub] = TITLES[view] || TITLES.overview;
  $('#page-title').textContent = t;
  $('#page-sub').textContent = sub;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (!fromHash) history.replaceState(null, '', '#/' + view);
  render();
  // 进账单页自动拉一次 AWS 真实账单（Cost Explorer 单次约 2–5 秒，只跑一次，之后用刷新按钮）
  if (view === 'billing' && !S.awsBill) loadAwsBill();
  // 总览页首次进入拉一次 Kaggle 配额（CLI 全量约 8 秒，服务端缓存 5 分钟）
  if (view === 'overview' && !S.kaggle) loadKaggle();
  // Colab 卡片：首次进入总览也探一次，失败只缓存 60 秒，换节点后会很快重试
  if (view === 'overview' && !S.colab) loadColab();
  // RunPod 卡片：没 Key 也会探（返回 NO_API_KEY），据此渲染「填 Key」的位置
  if (view === 'overview' && !S.runpod) loadRunpod();
}

/* ---------------- 视图：总览 ---------------- */
function renderOverview() {
  const st = S.state;
  if (!st) return '';
  const sm = st.summary;
  const hostsSorted = [...st.hosts].sort((a, b) => {
    const rank = { offline: 0, warn: 1, running: 2, idle: 3, stopped: 4 };
    return (rank[a.status] - rank[b.status]) || (b.metrics ? b.metrics.cpu : 0) - (a.metrics ? a.metrics.cpu : 0);
  });

  const statusBar = ['running', 'idle', 'warn', 'offline', 'stopped'].map((k) => {
    const count = st.hosts.filter((h) => h.status === k).length;
    if (!count) return '';
    const colors = { running: PAL.green, idle: '#9db4d8', warn: PAL.amber, offline: PAL.red, stopped: '#5a6780' };
    return `<i style="flex:${count};background:${colors[k]};opacity:.85"></i>`;
  }).join('');

  const kpi = `
  <div class="grid kpi-row">
    <div class="panel kpi">
      <div class="kpi-label">${ico('server')} 纳管主机</div>
      <div class="kpi-value">${sm.total}<small>台</small></div>
      <div class="kpi-meta">
        <span class="status running"><i></i>在线 ${sm.online}</span>
        <span>停机 ${sm.stopped}</span>
        ${sm.offline ? `<span style="color:#ff9aa3">失联 ${sm.offline}</span>` : ''}
      </div>
      <div style="display:flex;gap:2px;height:4px;margin-top:10px;border-radius:3px;overflow:hidden;background:rgba(255,255,255,.06)">${statusBar}</div>
    </div>
    <div class="panel kpi">
      <div class="kpi-label">${ico('wallet')} 本月支出</div>
      <div class="kpi-value">${money(sm.monthTotal)}</div>
      <div class="kpi-meta">今日 ${money(sm.todayTotal)} · 日均 ${money(st.summary.monthTotal / Math.max(1, new Date().getDate()))}
        <span class="trend-pill">${cny(sm.monthTotal)}</span></div>
      ${sm.mockMonthTotal > 0 ? `<div class="kpi-meta" style="margin-top:4px;color:var(--dim)">不含模拟主机演示金额 ${money(sm.mockMonthTotal)}</div>` : ''}
      <div class="kpi-spark">${sparkSVG((S.billing ? S.billing.trend : []).map((d) => d.amount), { color: PAL.blue, h: 46, auto: true })}</div>
    </div>
    <div class="panel kpi">
      <div class="kpi-label">${ico('pulse')} 预计月底</div>
      <div class="kpi-value">${money(sm.projected)}</div>
      <div class="kpi-meta">总预算 ${money(sm.budgetTotal)}
        <span class="trend-pill ${sm.projected > sm.budgetTotal ? 'bad' : 'good'}">${sm.projected > sm.budgetTotal ? '将超支' : '盈余 ' + money(sm.budgetTotal - sm.projected)}</span>
      </div>
      <div style="margin-top:9px">${meter('预算执行', sm.budgetUsedPct, '%', 75, 95)}</div>
    </div>
    <div class="panel kpi">
      <div class="kpi-label">${ico('bell')} 活跃告警</div>
      <div class="kpi-value" style="color:${sm.critical ? '#ff9aa3' : 'var(--text)'}">${sm.alerts}</div>
      <div class="kpi-meta">${sm.critical ? `<span style="color:#ff9aa3">${sm.critical} 条严重</span>` : '无严重告警'} · 平均 CPU ${pct(sm.cpuAvg)}</div>
      <div style="margin-top:10px;display:flex;gap:6px">${st.alerts.slice(0, 2).map((a) => `<span class="tag" title="${esc(a.title)}">${esc(a.title.slice(0, 14))}</span>`).join('') || '<span class="tag">一切正常</span>'}</div>
    </div>
  </div>`;

  const strip = `<div class="provider-strip">${st.providers.map((p) => {
    const usage = p.budget > 0 ? Math.min(100, (p.spend / p.budget) * 100) : 0;
    // Kaggle 没有主机，通用口径会显示「0 台 / CPU 0%」，看不出任何信息。
    // 有真实配额时改画配额：本周已用 GPU 小时 / 总额度 + 使用率。
    const kg = (p.id === 'kaggle' && S.kaggle && S.kaggle.ok) ? S.kaggle : null;
    const gpu = kg ? (kg.quotas || []).find((x) => x.resource === 'GPU') : null;
    if (kg && gpu) {
      const qUse = Math.max(0, Math.min(100, gpu.pct || 0));
      const tpu = (kg.quotas || []).find((x) => x.resource === 'TPU');
      return `<div class="pcard" data-provider="${p.id}" style="--pc:${p.color}">
        <div class="pcard-top"><i class="dot"></i><span>${esc(p.short)}</span><span class="n">GPU 配额</span></div>
        <div class="pcard-amount">${gpu.usedH}<span style="font-size:11px;color:var(--dim);font-weight:400"> / ${gpu.totalH}h</span></div>
        <div class="pcard-hint"><span>剩 ${gpu.remainingH}h · 已用 ${gpu.pct}%</span><span>${tpu ? 'TPU ' + tpu.usedH + '/' + tpu.totalH + 'h' : ''}</span></div>
        <div class="meter ${meterCls(qUse)}" style="margin-top:7px;height:3px"><b style="width:${qUse}%"></b></div>
      </div>`;
    }
    if (p.id === 'kaggle' && !gpu) {
      const bad = S.kaggle && S.kaggle.error;
      return `<div class="pcard" data-provider="${p.id}" style="--pc:${p.color}">
        <div class="pcard-top"><i class="dot"></i><span>${esc(p.short)}</span><span class="n">算力配额</span></div>
        <div class="pcard-amount" style="font-size:13px;color:${bad ? '#ff9aa3' : 'var(--dim)'};font-weight:500">${bad ? '读取失败' : '加载中…'}</div>
        <div class="pcard-hint" title="${esc(bad || '')}"><span>Kaggle 无主机 · 只看配额</span><span>—</span></div>
      </div>`;
    }
    // AWS 凭据过期时账单读不到，显示 $0.00 会撒谎 —— 改成明确标注
    const awsBlocked = p.id === 'aws' && (st.alerts || []).some((a) => a.id === 'aws-auth');
    if (awsBlocked) {
      return `<div class="pcard" data-provider="${p.id}" style="--pc:${p.color}">
        <div class="pcard-top"><i class="dot"></i><span>${esc(p.short)}</span><span class="n">${p.hostCount} 台</span></div>
        <div class="pcard-amount" style="font-size:15px;color:#ffb020;font-weight:500">账单停更</div>
        <div class="pcard-hint" title="AWS 采集凭据已过期，账单与 CloudWatch 暂停；主机负载已走 SSH 旁路继续采集">
          <span>凭据过期 · 需 aws login</span><span>CPU ${pct(p.cpuAvg)}</span>
        </div>
        ${p.budget > 0 ? `<div class="meter" style="margin-top:7px;height:3px"><b style="width:0%;background:var(--dim)"></b></div>` : ''}
      </div>`;
    }
    return `<div class="pcard" data-provider="${p.id}" style="--pc:${p.color}">
      <div class="pcard-top"><i class="dot"></i><span>${esc(p.short)}</span><span class="n">${p.hostCount} 台</span></div>
      <div class="pcard-amount">${money(p.spend)}</div>
      <div class="pcard-hint"><span>${p.budget > 0 ? '预算 ' + money(p.budget, 0) : '免费额度'}</span><span>CPU ${pct(p.cpuAvg)}</span></div>
      ${p.budget > 0 ? `<div class="meter" style="margin-top:7px;height:3px"><b style="width:${usage}%;background:${usage > 90 ? PAL.red : p.color}"></b></div>` : ''}
    </div>`;
  }).join('')}</div>`;

  const realCount = st.hosts.filter((h) => !isMock(h)).length;
  const realCountBadge = { real: realCount, mock: st.hosts.length - realCount, total: st.hosts.length, color: realCount === st.hosts.length ? '#7ef0c6' : '#ffcf7a' };

  const rows = hostsSorted.map((h) => {
    const m = h.metrics || {};
    const p = prov(h.providerId);
    return `<tr data-host="${h.id}">
      <td>
        <div class="host-cell">
          <div class="host-avatar" style="background:linear-gradient(145deg,${p.color},${p.color}99)">${esc(p.short)}</div>
          <div>
            <div class="host-name">${esc(h.name)}${h.specs.gpu ? `<span class="tag">${esc(h.specs.gpu)}</span>` : ''}${mockBadge(h)}</div>
            <div class="host-meta">${esc(h.region)} · ${esc(h.role || '—')} · ${esc(modeLabel(h))}</div>
          </div>
        </div>
      </td>
      <td>${statusChip(h)}</td>
      <td style="width:110px">${meter('CPU', m.cpu)}</td>
      <td style="width:110px">${meter('MEM', m.mem)}</td>
      <td style="width:110px">${meter('DISK', m.disk, '%', 80, 90)}</td>
      <td class="num" style="color:var(--text-2)">${m.netIn ? (m.netIn > 1024 ? (m.netIn / 1024).toFixed(1) + ' MB/s' : m.netIn.toFixed(0) + ' KB/s') : '—'}</td>
      <td style="width:96px">${sparkSVG((m.live || []).slice(-40).map((x) => x.cpu), { w: 96, h: 26, color: h.status === 'offline' ? PAL.red : p.color, fill: false, auto: true })}</td>
      <td class="num" style="font-variant-numeric:tabular-nums">${money(h.cost.month)}</td>
    </tr>`;
  }).join('');

  const alerts = st.alerts.slice(0, 5).map(alertRow).join('') || '<div class="empty">暂无告警，系统运行平稳</div>';

  // 免费额度：Kaggle 用真实配额覆盖（kaggle quota 接口），其余仍是模拟值
  const kg = (S.kaggle && S.kaggle.ok) ? S.kaggle : null;
  const quotaRows = [];
  for (const [k, q] of Object.entries(st.quota)) {
    const p = prov(k);
    const live = kg ? (kg.quotas || []).find((x) => x.resource === 'GPU') : null;
    const used = live ? live.usedH : q.used;
    const limit = live ? live.totalH : q.limit;
    const note = live
      ? `${fmtReset(live.refreshAt)} · 剩 ${live.remainingH} ${q.unit}`
      : (q.resetInDays ? `${q.resetInDays} 天后重置` : '免费额度 · 无现金账单');
    quotaRows.push({ key: k, p, label: live ? '本周 GPU 配额' : q.label, used, limit, unit: q.unit, note, real: !!live });
    // TPU 是 Kaggle 独有的真实配额，一并列出
    const tpu = kg ? (kg.quotas || []).find((x) => x.resource === 'TPU') : null;
    if (k === 'kaggle' && tpu) {
      quotaRows.push({ key: k + '-tpu', p, label: '本周 TPU 配额', used: tpu.usedH, limit: tpu.totalH, unit: q.unit, note: `${fmtReset(tpu.refreshAt)} · 剩 ${tpu.remainingH} ${q.unit}`, real: true });
    }
  }
  const quotas = quotaRows.map((q) => {
    const usage = Math.min(100, (q.used / q.limit) * 100);
    return `<div class="quota-row">
      <div class="quota-head"><span style="display:flex;align-items:center;gap:7px"><i class="dot" style="width:7px;height:7px;border-radius:50%;background:${q.p.color}"></i>${esc(q.p.short)} · ${esc(q.label)}${q.real ? '<span class="tag" style="margin-left:2px;font-size:9px;padding:0 4px">真实</span>' : ''}</span>
        <b>${q.used} / ${q.limit} ${q.unit}</b></div>
      <div class="meter ${usage > 80 ? 'amber' : 'green'}" style="height:4px"><b style="width:${usage}%"></b></div>
      <div class="quota-note">${esc(q.note)}</div>
    </div>`;
  }).join('');

  // Kaggle notebook 列表（真实，来自 kaggle kernels list / status）
  const kgCard = (() => {
    if (!kg) {
      return `<div class="panel"><div class="panel-head"><div class="panel-title">${ico('terminal')} Kaggle Notebooks</div>
        <button class="btn ghost sm" id="kaggle-load">接入</button></div>
        <div class="panel-body"><div class="empty" style="padding:10px 0;font-size:11.5px">${esc((S.kaggle && S.kaggle.error) || 'Kaggle 没有主机概念，接入的是算力配额与 notebook 运行状态')}</div></div></div>`;
    }
    const stColor = { RUNNING: PAL.green, QUEUED: PAL.amber, ERROR: PAL.red, CANCEL: PAL.dim, COMPLETE: '#9db4d8', NO_SESSION: 'var(--dim)' };
    const stLabel = (s) => s === 'NO_SESSION' ? '未运行' : (s || '—');
    const list = (kg.kernels || []).slice(0, 6).map((x) => `
      <div class="quota-row" style="padding:7px 0">
        <div class="quota-head" style="gap:8px">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(x.title)}">${esc(x.title || x.ref.split('/').pop())}</span>
          <b style="flex:0 0 auto;color:${stColor[x.status] || 'var(--dim)'};font-size:10px">${esc(stLabel(x.status))}</b>
        </div>
        <div class="quota-note" style="display:flex;justify-content:space-between;gap:8px">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.ref)}</span>
          <span style="flex:0 0 auto">${x.lastRunAt ? fmtAgo(x.lastRunAt) : '未运行'}</span>
        </div>
      </div>`).join('');
    return `<div class="panel">
      <div class="panel-head"><div class="panel-title">${ico('terminal')} Kaggle Notebooks</div>
        <div class="panel-sub">${esc(kg.username || '')} · ${(kg.kernels || []).length} 个 · ${kg.authMethod === 'OAUTH' ? 'OAuth 自动续期' : esc(kg.authMethod || '未知认证')}</div>
        <button class="btn ghost sm" id="kaggle-load">刷新</button></div>
      <div class="panel-body flush">${list || '<div class="empty" style="padding:10px 0;font-size:11.5px">该账号下还没有 notebook</div>'}</div>
    </div>`;
  })();

  // Google Colab（官方 colaboratory API）：能监控的是「订阅档位 + 运行时」，不是主机与配额小时
  const colabCard = (() => {
    const c = S.colab;
    const head = (sub, btn) => `<div class="panel-head"><div class="panel-title">${ico('terminal')} Google Colab</div>
      <div class="panel-sub">${sub}</div><button class="btn ghost sm" id="colab-load">${btn}</button></div>`;
    if (!c) {
      return `<div class="panel">${head('官方 Colab API · 未连接', '接入')}
        <div class="panel-body"><div class="empty" style="padding:8px 0;font-size:11.5px">
          Colab 没有主机和配额小时接口，可监控订阅档位与运行时。需要在能访问 Google 的节点下配好 OAuth 凭据。</div></div></div>`;
    }
    if (!c.ok) {
      const netBad = c.code === 'NETWORK';
      const noCred = c.code === 'NO_CREDENTIALS';
      const steps = noCred ? `
        <ol style="margin:6px 0 0;padding-left:16px;font-size:10.5px;line-height:1.75;color:var(--dim)">
          <li>GCP 建项目 → 启用 <code>colaboratory.googleapis.com</code></li>
          <li>建 OAuth 客户端，类型选「桌面应用」→ 拿 client_id / secret</li>
          <li>跑 <code style="color:var(--fg)">node scripts/colab-auth.mjs --client-id ID --client-secret SECRET</code></li>
          <li>网关卡住时设 <code>CLOUDOPS_PROXY=http://127.0.0.1:端口</code> 指定代理</li>
        </ol>` : '';
      return `<div class="panel">${head(netBad ? '网络不可达' : noCred ? '待授权' : '接入失败', '重试')}
        <div class="panel-body">
          <div style="font-size:11.5px;color:${netBad ? '#ff9aa3' : 'var(--dim)'};word-break:break-all">${esc(c.error || '未知错误')}</div>
          ${steps}
          ${c.hint ? `<div class="quota-note" style="margin-top:5px;line-height:1.5;word-break:break-all">${esc(c.hint)}</div>` : ''}
          <div class="quota-note" style="margin-top:4px;font-family:ui-monospace;font-size:10px">code=${esc(c.code || '')}${c.cached ? ' · 缓存 ' + c.cacheAgeSec + 's' : ''}</div>
        </div></div>`;
    }
    const sub = c.subscription || {};
    const tierRaw = String(sub.tier || sub.name || '');
    const tier = /PRO_PLUS/i.test(tierRaw) ? 'Pro+ 档'
      : /PRO\b|SUBSCRIPTION_TIER_PRO/i.test(tierRaw.replace('PRO_PLUS', '')) ? 'Pro 档'
      : /FREE/i.test(tierRaw) ? '免费档'
      : (tierRaw || '未知档位');
    const runs = (c.runtimes || []).slice(0, 5).map((r) => `
      <div class="quota-row" style="padding:7px 0">
        <div class="quota-head" style="gap:8px">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.name)}">${esc(r.machineType || r.id || '运行时')}${r.accelerator ? ' · ' + esc(r.accelerator) + (r.acceleratorCount ? '×' + r.acceleratorCount : '') : ''}</span>
          <b style="flex:0 0 auto;color:${/RUNNING|ACTIVE|IDLE/i.test(r.state) ? PAL.green : 'var(--dim)'};font-size:10px">${esc(r.state || '—')}</b>
        </div>
        <div class="quota-note" style="display:flex;justify-content:space-between;gap:8px">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.id)}</span>
          <span style="flex:0 0 auto">${r.updatedAt ? fmtAgo(r.updatedAt) : ''}</span>
        </div>
      </div>`).join('');
    return `<div class="panel">
      <div class="panel-head"><div class="panel-title">${ico('terminal')} Google Colab</div>
        <div class="panel-sub">${esc(tier)}${sub.expirationTime ? ' · 到期 ' + esc(String(sub.expirationTime).slice(0, 10)) : ''} · ${(c.runtimes || []).length} 个运行时</div>
        <button class="btn ghost sm" id="colab-load">刷新</button></div>
      <div class="panel-body flush">${runs || `<div class="empty" style="padding:8px 0;font-size:11.5px">当前没有分配中的运行时${/FREE/i.test(tierRaw) ? '（免费档只在浏览器打开 notebook 时才分配，用完即回收；这一档拿不到"剩余 GPU 小时"这种数字）' : ''}</div>`}</div>
    </div>`;
  })();

  // RunPod（GraphQL）：按秒租 GPU，能拿到余额 / 时费 / Pod 列表；账单明细没有 API
  const rpCard = (() => {
    const c = S.runpod;
    const head = (sub, btn) => `<div class="panel-head"><div class="panel-title">${ico('cpu')} RunPod GPU</div>
      <div class="panel-sub">${sub}</div>${btn ? `<button class="btn ghost sm" id="runpod-load">${btn}</button>` : ''}</div>`;
    if (!c) {
      return `<div class="panel">${head('按秒计费 · 未检测', '检测')}
        <div class="panel-body"><div class="empty" style="padding:8px 0;font-size:11.5px">
          按秒租 GPU（4090 / A100 / H100），有自己的实例和余额。需要一把 API Key，没账号就先空着。</div></div></div>`;
    }
    if (!c.ok) {
      const needKey = c.code === 'NO_API_KEY' || c.code === 'BAD_KEY';
      const label = c.code === 'NO_API_KEY' ? '待填 API Key' : c.code === 'BAD_KEY' ? 'Key 无效' : c.code === 'NETWORK' ? '网络不可达' : '接入失败';
      const form = needKey ? `
        <div class="key-input">
          <input id="runpod-key" type="password" autocomplete="off" spellcheck="false"
            placeholder="rpa_xxxxxxxx" value="${esc(S.runpodKeyDraft || '')}">
          <button class="btn sm" id="runpod-save">保存</button>
        </div>
        <div class="quota-note" style="margin-top:5px;line-height:1.6">runpod.io → Settings → API Keys 生成，只写到本机 <code>~/.runpod/api_key</code>（0600），不上传任何地方。</div>` : '';
      return `<div class="panel">${head(label, '重试')}
        <div class="panel-body">
          <div style="font-size:11.5px;color:${c.code === 'NETWORK' ? '#ff9aa3' : 'var(--dim)'};word-break:break-all">${esc(c.error || '未知错误')}</div>
          ${form}
          ${c.hint && !needKey ? `<div class="quota-note" style="margin-top:5px;line-height:1.5">${esc(c.hint)}</div>` : ''}
          <div class="quota-note" style="margin-top:4px;font-family:ui-monospace;font-size:10px">code=${esc(c.code || '')}${c.cached ? ' · 缓存 ' + c.cacheAgeSec + 's' : ''}</div>
        </div></div>`;
    }
    const money = (v) => (v == null ? '—' : '$' + Number(v).toFixed(2));
    const pods = (c.pods || []).slice(0, 5).map((p) => `
      <div class="quota-row" style="padding:7px 0">
        <div class="quota-head" style="gap:8px">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(p.id)}">${esc(p.name)}</span>
          <b style="flex:0 0 auto;color:${/RUNNING|ACTIVE/.test(p.status) ? PAL.green : 'var(--dim)'};font-size:10px">${esc(p.status)}</b>
        </div>
        <div class="quota-note" style="display:flex;justify-content:space-between;gap:8px">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${p.costPerHr != null ? '$' + Number(p.costPerHr).toFixed(2) + '/h' : '—'}${p.uptimeSec ? ' · 跑了 ' + Math.floor(p.uptimeSec / 3600) + 'h' : ''}</span>
          <span style="flex:0 0 auto">${esc(p.host || '')}</span>
        </div>
      </div>`).join('');
    const stat = (label, value, color) => `<div style="flex:1 1 0;min-width:0">
      <div class="quota-note" style="font-size:10px">${label}</div>
      <div style="font-size:15px;font-weight:600;color:${color || 'var(--text)'};white-space:nowrap">${value}</div></div>`;
    return `<div class="panel">
      <div class="panel-head"><div class="panel-title">${ico('cpu')} RunPod GPU</div>
        <div class="panel-sub">${c.podCount || 0} 个 Pod · ${c.runningCount || 0} 个运行中${c.keySource === 'env' ? ' · Key 来自 env' : ''}</div>
        <button class="btn ghost sm" id="runpod-load">刷新</button></div>
      <div class="panel-body" style="display:flex;gap:14px;flex-wrap:wrap;padding-bottom:2px">
        ${stat('账户余额', money(c.balance), c.balance == null ? null : (c.balance < 5 ? PAL.amber : PAL.green))}
        ${stat('当前时费', money(c.spendPerHr) + '/h', c.spendPerHr > 0 ? PAL.amber : null)}
        ${stat('按此速率日耗', money(c.burnPerDay))}
        ${stat('余额可撑', c.balanceDays == null ? '—' : c.balanceDays + ' 天')}
      </div>
      <div class="panel-body flush" style="border-top:1px solid var(--line)">${pods || '<div class="empty" style="padding:8px 0;font-size:11.5px">没有 Pod 在跑（这是好事：没机器就不烧钱）</div>'}</div>
    </div>`;
  })();

  const incidents = [
    ...st.alerts.filter((a) => a.historical),
  ].slice(0, 3).map((a) => `<div class="alert-item">
      <div class="alert-ico ${a.level}">${a.level === 'ok' ? '✓' : a.level === 'info' ? 'i' : '!'}</div>
      <div><div class="alert-title">${esc(a.title)}${a.mock ? ' <span style="font-size:9px;padding:1px 4px;border:1px solid var(--line);border-radius:3px;color:var(--dim);vertical-align:middle">示例</span>' : ''}</div>
        <div class="alert-detail">${esc(a.detail)}</div>
        <div class="alert-time">${fmtAgo(a.at)}</div></div>
    </div>`).join('');

  return `${kpi}
  <div style="margin:16px 0">${strip}</div>
  <div class="cols-2">
    <div class="panel">
      <div class="panel-head">
        <div class="panel-title">${ico('pulse')} 实时资源水位</div>
        <div class="panel-sub">每 3 秒刷新 · 点击行查看详情 · <span style="color:${realCountBadge.color}">真实 ${realCountBadge.real} / ${realCountBadge.total} 台</span>${realCountBadge.mock ? `，其余 ${realCountBadge.mock} 台为模拟` : ''}</div>
      </div>
      <div class="panel-body flush" style="overflow-x:auto">
        <table class="tbl">
          <thead><tr><th>主机</th><th>状态</th><th>CPU</th><th>内存</th><th>磁盘</th><th class="num">入网</th><th>5 分钟</th><th class="num">本月成本</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
    <div class="stack">
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('bell')} 告警</div>
          <button class="btn ghost sm" data-goto="alerts">全部 ${st.alerts.filter((a) => !a.historical).length} →</button></div>
        <div class="panel-body flush">${alerts}</div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('cloud')} 免费额度</div><div class="panel-sub">不产生现金账单</div></div>
        <div class="panel-body flush">${quotas}</div>
      </div>
      ${kgCard}
      ${colabCard}
      ${rpCard}
      ${incidents ? `<div class="panel"><div class="panel-head"><div class="panel-title">${ico('terminal')} 近期事件</div></div><div class="panel-body flush">${incidents}</div></div>` : ''}
    </div>
  </div>`;
}

function alertRow(a) {
  const time = a.level === 'ok' ? '✓' : a.level === 'info' ? 'i' : '!';
  return `<div class="alert-item" ${a.hostId ? `data-host="${a.hostId}" style="cursor:pointer"` : ''}>
    <div class="alert-ico ${a.level}">${time}</div>
    <div style="min-width:0">
      <div class="alert-title">${esc(a.title)}</div>
      <div class="alert-detail">${esc(a.detail)}</div>
      <div class="alert-time">${fmtAgo(a.at)}</div>
    </div>
  </div>`;
}

/* ---------------- 视图：云主机 ---------------- */
function renderHosts() {
  const st = S.state;
  if (!st) return '';
  let list = st.hosts;
  if (S.filter.provider !== 'all') list = list.filter((h) => h.providerId === S.filter.provider);
  if (S.filter.source === 'real') list = list.filter((h) => !isMock(h));
  if (S.filter.source === 'mock') list = list.filter((h) => isMock(h));
  if (S.filter.status !== 'all') {
    if (S.filter.status === 'active') list = list.filter((h) => h.status === 'running' || h.status === 'idle' || h.status === 'warn');
    else list = list.filter((h) => h.status === S.filter.status);
  }
  const q = S.filter.q.trim().toLowerCase();
  if (q) list = list.filter((h) => [h.name, h.region, h.role, h.ip, h.sshAlias, (h.tags || []).join(' ')].join(' ').toLowerCase().includes(q));

  const counts = {
    all: st.hosts.length,
    active: st.hosts.filter((h) => ['running', 'idle', 'warn'].includes(h.status)).length,
    running: st.hosts.filter((h) => h.status === 'running').length,
    stopped: st.hosts.filter((h) => h.status === 'stopped').length,
    offline: st.hosts.filter((h) => h.status === 'offline').length
  };

  const chips = [['all', '全部'], ['active', '在运行'], ['stopped', '已停机'], ['offline', '失联']].map(([k, label]) =>
    `<button class="chip ${S.filter.status === k ? 'active' : ''}" data-status="${k}">${label}<span class="c">${counts[k] || 0}</span></button>`).join('');

  const srcCounts = {
    all: st.hosts.length,
    real: st.hosts.filter((h) => !isMock(h)).length,
    mock: st.hosts.filter((h) => isMock(h)).length
  };
  const srcChips = [['all', '全部来源'], ['real', '真实采集'], ['mock', '模拟数据']].map(([k, label]) =>
    `<button class="chip ${S.filter.source === k ? 'active' : ''}" data-source="${k}">${label}<span class="c">${srcCounts[k]}</span></button>`).join('');

  const cards = list.map((h) => {
    const p = prov(h.providerId);
    const m = h.metrics || {};
    return `<div class="hcard" data-host="${h.id}">
      <div class="hcard-top">
        <div class="host-avatar" style="background:linear-gradient(145deg,${p.color},${p.color}99);width:34px;height:34px;border-radius:10px">${esc(p.short)}</div>
        <div style="flex:1;min-width:0">
          <div class="hcard-title">${esc(h.name)}${mockBadge(h)}</div>
          <div class="hcard-role">${esc(h.region)} · ${esc(h.role || '—')} · ${esc(modeLabel(h))}</div>
        </div>
        ${statusChip(h)}
      </div>
      <div class="hcard-spec">
        <span class="tag">${h.specs.vcpu}vCPU</span><span class="tag">${h.specs.ramGB}G 内存</span><span class="tag">${h.specs.diskGB}G 盘</span>
        ${h.specs.gpu ? `<span class="tag" style="color:#ffcf7a">${esc(h.specs.gpu)}</span>` : ''}
        ${(h.tags || []).slice(0, 2).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
      </div>
      <div class="hcard-metrics">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          ${meter('CPU', m.cpu)}${meter('内存', m.mem)}
        </div>
        ${meter('磁盘', m.disk, '%', 80, 90)}
      </div>
      <div class="mini-spark">${sparkSVG((m.live || []).slice(-60).map((x) => x.cpu), { w: 280, h: 34, color: h.status === 'offline' ? PAL.red : p.color, auto: true, dash: isMock(h) })}</div>
      <div class="hcard-foot">
        <span style="display:flex;align-items:center;gap:5px">${h.mode !== 'mock' ? ico('terminal') : ico('cloud')} ${h.mode === 'ssh' ? esc(h.sshAlias || 'ssh') : h.mode === 'instabox' ? esc('instabox:' + (h.instaboxName || '') + (h.instaboxProfile ? '@' + h.instaboxProfile : '')) : h.mode === 'aws' ? esc('aws:' + (h.awsInstanceId || '')) : esc(p.short + ' · 未接入')}</span>
        <span class="cost">${money(h.cost.month)}<span style="color:var(--dim);font-weight:400">/月</span></span>
      </div>
    </div>`;
  }).join('');

  return `<div class="filter-bar">
    ${chips}
    <span style="width:14px"></span>${srcChips}
    <div class="filter-spacer"></div>
    <select class="select" id="filter-provider">
      <option value="all">全部服务商</option>
      ${st.providers.map((p) => `<option value="${p.id}" ${S.filter.provider === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
    </select>
  </div>
  ${list.length ? `<div class="host-grid">${cards}</div>` : `<div class="panel"><div class="empty" style="flex-direction:column;gap:10px">
    ${S.filter.provider === 'kaggle'
    ? `<div>Kaggle 不提供「主机」，它给的是 notebook 算力（GPU / TPU 每周配额）。<br>配额使用率和 notebook 运行状态在总览页。</div>
       <button class="btn sm" data-goto="overview">去总览页查看 Kaggle 配额</button>`
    : `<div>没有匹配的主机${q ? '，试试换个关键词' : ''}</div>`}
  </div></div>`}`;
}

/* ---------------- 视图：账单 ---------------- */
function renderBilling() {
  const st = S.state;
  if (!st || !S.billing) return '<div class="panel"><div class="empty">账单加载中…</div></div>';
  // AWS 段用 Cost Explorer 的毛额替换模拟值，其余服务商仍是模拟口径，
  // 避免同一页出现「$34.39 本月支出」和「AWS 真实 $4.06」两个打架的数字。
  const b = (() => {
    const base = S.billing;
    const realAws = (S.awsBill && typeof S.awsBill.gross === 'number') ? S.awsBill.gross : null;
    if (realAws == null) return { ...base, awsReal: false };
    const byProvider = base.byProvider.map((p) => ((p.providerId || p.id) === 'aws' ? { ...p, amount: realAws } : p));
    const monthTotal = +byProvider.reduce((a, p) => a + p.amount, 0).toFixed(2);
    const dayNo = new Date().getDate();
    return {
      ...base,
      byProvider,
      monthTotal,
      avgPerDay: +(monthTotal / Math.max(1, dayNo)).toFixed(2),
      budgetUsedPct: +(monthTotal / Math.max(1, base.budgetTotal) * 100).toFixed(1),
      awsReal: true
    };
  })();
  const growth = b.lastMonthTotal ? ((b.monthTotal - b.lastMonthTotal) / b.lastMonthTotal) * 100 : 0;
  const dayNo = new Date().getDate();
  const daysInMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();

  const kpi = `<div class="grid kpi-row">
    <div class="panel kpi"><div class="kpi-label">${ico('wallet')} 本月支出</div>
      <div class="kpi-value">${money(b.monthTotal)}</div>
      <div class="kpi-meta">${cny(b.monthTotal)} · 截至 ${b.month}-${pad2(dayNo)}${b.awsReal ? ' · AWS 为真实账单' : ''}
        ${b.mockMonthTotal > 0 ? `<br><span style="color:var(--dim)">模拟主机演示金额 ${money(b.mockMonthTotal)} 未计入</span>` : ''}</div></div>
    <div class="panel kpi"><div class="kpi-label">${ico('arrow')} 上月对比</div>
      <div class="kpi-value">${money(b.lastMonthTotal)}</div>
      <div class="kpi-meta"><span class="trend-pill ${growth > 0 ? '' : 'good'}">本月进度 ${((b.monthTotal / Math.max(1, b.lastMonthTotal)) * 100).toFixed(0)}%</span> 同期对比需满月</div></div>
    <div class="panel kpi"><div class="kpi-label">${ico('pulse')} 日均</div>
      <div class="kpi-value">${money(b.avgPerDay)}</div>
      <div class="kpi-meta">按本月 ${dayNo} 天平均 · 今日 ${money(b.todayTotal)}</div></div>
    <div class="panel kpi"><div class="kpi-label">${ico('wallet')} 预算执行</div>
      <div class="kpi-value">${b.budgetUsedPct}<small>%</small></div>
      <div class="kpi-meta">${money(b.monthTotal)} / ${money(b.budgetTotal)} · 剩余 ${money(Math.max(0, b.budgetTotal - b.monthTotal))}</div>
      <div style="margin-top:9px">${meter('月度预算', b.budgetUsedPct, '%', 80, 100)}</div></div>
  </div>`;

  const donut = `<div class="donut-wrap">
    <div>${donutSVG(b.byProvider)}</div>
    <div class="donut-legend">
      ${b.byProvider.map((p) => `<div class="dl-row">
        <i class="dot" style="background:${p.color}"></i>
        <span>${esc(p.name)}</span>
        <span class="amt">${money(p.amount)}</span>
        <div class="bar" style="grid-column:1/-1"><b style="width:${p.amount ? Math.max(2, (p.amount / Math.max(...b.byProvider.map((x) => x.amount))) * 100) : 0}%;background:${p.color}"></b></div>
      </div>`).join('')}
      ${b.byHost.length === 0 ? '<div class="empty">暂无支出</div>' : ''}
    </div>
  </div>`;

  const kinds = b.byKind.map((k) => {
    const label = { compute: '计算实例', storage: '存储', egress: '出网流量' }[k.kind] || k.kind;
    const share = (k.amount / Math.max(1, b.monthTotal)) * 100;
    return `<div style="margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px"><span>${label}</span><span style="color:var(--text-2);font-variant-numeric:tabular-nums">${money(k.amount)} · ${share.toFixed(0)}%</span></div>
      ${meter('', share, '%', 200, 300)}
    </div>`;
  }).join('');

  const hostRows = b.byHost.slice(0, 14).map((h) => {
    const host = st.hosts.find((x) => x.id === h.hostId) || { specs: {}, region: '—', providerId: h.providerId, status: 'stopped' };
    const p = prov(h.providerId);
    const share = (h.amount / Math.max(1, b.byHost[0].amount)) * 100;
    return `<tr data-host="${h.hostId}">
      <td><div class="host-cell"><div class="host-avatar" style="background:linear-gradient(145deg,${p.color},${p.color}99);width:26px;height:26px;border-radius:8px;font-size:10px">${esc(p.short)}</div>
      <div><div class="host-name">${esc(h.name)}</div><div class="host-meta">${esc(host.region)}</div></div></div></td>
      <td style="min-width:120px"><div class="meter green" style="height:4px"><b style="width:${share}%;background:${p.color}"></b></div></td>
      <td class="num">${money(h.amount)}</td>
      <td class="num" style="color:var(--muted)">${money(h.amount / Math.max(1, dayNo))}</td>
    </tr>`;
  }).join('');

  const invRows = (b.invoices || []).slice().reverse().slice(0, 9).map((inv) => `
    <tr><td style="font-family:var(--mono);font-size:11.5px">${inv.month}</td>
      <td>${esc(prov(inv.providerId).name)}</td>
      <td class="num">${money(inv.amount)}</td>
      <td><span class="invoice-status">已结清</span>${inv.mock ? ' <span class="tag" title="演示数据，非真实发票">示例</span>' : ''}</td>
      <td style="color:var(--dim);font-size:11.5px">${inv.paidAt}</td></tr>`).join('');

  const awsCard = awsBillCard();
  // 趋势图优先用 AWS 真实账单（抵扣前日消耗），没有才退回演示数据
  const realDaily = (S.awsBill && Array.isArray(S.awsBill.daily) && S.awsBill.daily.length) ? S.awsBill.daily : null;
  const trend = realDaily || b.trend;

  return `${kpi}${awsCard}
  <div class="cols-2" style="margin-top:16px">
    <div class="panel">
      <div class="panel-head"><div class="panel-title">${ico('pulse')} 近 ${trend.length} 天支出趋势</div>
        <div class="panel-sub">单位 USD · ${realDaily ? 'AWS 真实账单（抵扣前）' : '演示数据'}</div></div>
      <div class="panel-body"><div class="chart-wrap" id="billing-chart"></div>
        <div class="legend"><span><i style="background:${PAL.blue}"></i>日支出</span><span style="color:var(--dim)">最高 ${money(Math.max(...trend.map((d) => d.amount)))} / 最低 ${money(Math.min(...trend.map((d) => d.amount)))}</span></div>
      </div>
    </div>
    <div class="panel">
      <div class="panel-head"><div class="panel-title">${ico('wallet')} 成本构成</div><div class="panel-sub">按计费项</div></div>
      <div class="panel-body">${kinds || '<div class="empty">暂无</div>'}</div>
    </div>
  </div>
  <div class="cols-2" style="margin-top:16px">
    <div class="panel">
      <div class="panel-head"><div class="panel-title">${ico('server')} 按主机成本</div><div class="panel-sub">本月累计</div></div>
      <div class="panel-body flush" style="overflow-x:auto">
        <table class="tbl"><thead><tr><th>主机</th><th>占比</th><th class="num">本月</th><th class="num">日均</th></tr></thead>
        <tbody>${hostRows || '<tr><td colspan="4" class="empty">暂无数据</td></tr>'}</tbody></table>
      </div>
    </div>
    <div class="stack">
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('cloud')} 服务商预算</div></div>
        <div class="panel-body">${b.byProvider.filter((p) => p.budget > 0).map((p) => {
          const u = Math.min(100, (p.amount / p.budget) * 100);
          return `<div style="margin-bottom:12px"><div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:5px">
            <span style="display:flex;gap:6px;align-items:center"><i style="width:7px;height:7px;border-radius:50%;background:${p.color}"></i>${esc(p.short || p.name)}</span>
            <span style="color:var(--text-2);font-variant-numeric:tabular-nums">${money(p.amount)} / ${money(p.budget, 0)}</span></div>
            ${meter('', u, '%', 80, 100)}</div>`;
        }).join('') || '<div class="empty">尚未设置预算</div>'}</div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('wallet')} 历史账单</div></div>
        <div class="panel-body flush" style="overflow-x:auto">
          <table class="tbl"><thead><tr><th>月份</th><th>服务商</th><th class="num">金额</th><th>状态</th><th>支付日</th></tr></thead>
          <tbody>${invRows || '<tr><td colspan="5" class="empty">暂无账单</td></tr>'}</tbody></table>
        </div>
      </div>
    </div>
  </div>`;
}


/* ---------------- 接入 AWS ---------------- */
const AWS = { status: null, list: [], picked: new Set(), region: '', profile: '', busy: false };

function awsStatusHTML() {
  const st = AWS.status;
  if (!st) return '检查 AWS CLI 与凭据…';
  if (!st.cli) return '<span class="bad">没有找到 aws 命令</span>：请安装 AWS CLI v2 并确保在 PATH 里。';
  if (!st.auth) {
    return `<b>CLI 已安装，但凭据不可用</b><br>
      <span class="bad">${esc(st.error || '无法获取调用身份')}</span><br>
      在本机终端执行一次 <code>aws login</code>（会打开浏览器完成登录，之后凭据自动续期），再回来点「重新检查」。`;
  }
  return `<b class="good">已连接</b> 账号 <b>${esc(st.account || '—')}</b> · 区域 <b>${esc(st.region || '未设置')}</b>
    <div style="color:var(--dim);font-size:10.5px;margin-top:4px">${esc(st.arn || '')}</div>`;
}

function renderAwsList() {
  const box = $('#aws-list');
  if (!box) return;
  if (AWS.busy) { box.innerHTML = '<div class="empty">正在扫描 EC2 实例…</div>'; return; }
  if (!AWS.list.length) { box.innerHTML = '<div class="empty">还没有结果，填好区域后点「扫描 EC2 实例」</div>'; return; }
  box.innerHTML = AWS.list.map((i) => `<label class="aws-row">
      <input type="checkbox" data-iid="${esc(i.instanceId)}" ${AWS.picked.has(i.instanceId) ? 'checked' : ''} />
      <div style="min-width:0;flex:1">
        <div class="nm">${esc(i.name)} ${i.state ? `<span class="status ${i.state === 'running' ? 'running' : 'idle'}"><i></i>${esc(i.state)}</span>` : ''}</div>
        <div class="meta">${esc(i.type)} · ${esc(i.az || i.region)} · ${esc(i.publicIp || '无公网 IP')}</div>
      </div>
      <div class="id">${esc(i.instanceId)}</div>
    </label>`).join('');
  wireAwsChecks();
}

function wireAwsChecks() {
  document.querySelectorAll('#aws-list input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) AWS.picked.add(cb.dataset.iid); else AWS.picked.delete(cb.dataset.iid);
      updateAwsCount();
    });
  });
}

function updateAwsCount() {
  const n = AWS.picked.size;
  const total = AWS.list.length;
  $('#aws-count').textContent = total ? `已选 ${n} / ${total} 台实例` : '尚未扫描';
  $('#aws-import').disabled = n === 0;
}

async function awsCheck() {
  AWS.profile = $('#aws-profile').value.trim();
  $('#aws-status').innerHTML = '检查 AWS CLI 与凭据…';
  try {
    const st = await api('/api/aws/status' + (AWS.profile ? '?profile=' + encodeURIComponent(AWS.profile) : ''));
    AWS.status = st;
    if (st.region && !$('#aws-region').value) $('#aws-region').value = st.region;
  } catch (e) {
    AWS.status = { cli: true, auth: false, error: e.message };
  }
  $('#aws-status').innerHTML = awsStatusHTML();
  if (AWS.status && AWS.status.auth && AWS.status.region && !$('#aws-region').value) $('#aws-region').value = AWS.status.region;
}

async function awsScan() {
  const region = $('#aws-region').value.trim();
  AWS.profile = $('#aws-profile').value.trim();
  if (!region) { toast('先填区域，例如 us-east-2', 'err'); return; }
  AWS.busy = true; AWS.list = []; AWS.picked.clear(); renderAwsList(); updateAwsCount();
  $('#aws-hint').textContent = '调用 ec2:DescribeInstances…';
  try {
    const r = await api('/api/aws/instances?region=' + encodeURIComponent(region) + (AWS.profile ? '&profile=' + encodeURIComponent(AWS.profile) : ''));
    AWS.list = r.instances || [];
    $('#aws-hint').textContent = r.error ? '' : `扫描完成 · ${region}`;
    if (r.error) { $('#aws-status').innerHTML = `<span class="bad">${esc(r.error)}</span>`; }
  } catch (e) {
    $('#aws-hint').textContent = '';
    $('#aws-status').innerHTML = `<span class="bad">${esc(e.message)}</span>`;
  }
  AWS.busy = false; renderAwsList(); updateAwsCount();
}

async function awsImport() {
  const region = $('#aws-region').value.trim();
  AWS.profile = $('#aws-profile').value.trim();
  const ids = [...AWS.picked];
  if (!ids.length) return;
  const btn = $('#aws-import');
  btn.disabled = true; btn.textContent = '导入中…';
  try {
    const replaceMock = !!($('#aws-replace-mock') && $('#aws-replace-mock').checked);
    const r = await api('/api/aws/import', { method: 'POST', body: JSON.stringify({ region, profile: AWS.profile, instanceIds: ids, replaceMock }) });
    toast(`已导入 ${r.created} 台、更新 ${r.updated} 台${r.removedMock ? `，清掉 ${r.removedMock} 台模拟主机` : ''}`, 'ok');
    await refreshState();
    closeAws();
  } catch (e) { toast(e.message, 'err'); }
  btn.disabled = false; btn.textContent = '导入选中';
}

function openAws() {
  $('#aws-mask').classList.add('show');
  $('#aws-modal').classList.add('show');
  AWS.list = []; AWS.picked.clear();
  renderAwsList(); updateAwsCount();
  awsCheck();
}
function closeAws() {
  $('#aws-mask').classList.remove('show');
  $('#aws-modal').classList.remove('show');
}

/* AWS 真实账单卡片：毛额 / 抵扣 / 净额 / 预测月末 + 抵扣金余额
   注意：Cost Explorer 按服务单维度分组时会把 Credit 摊回各自服务，得到的其实是净额（常常是 0），
   所以要显示「控制台那种毛额」，必须用服务 × 记录类型双维度，后端 costs() 已处理。 */
function awsBillCard() {
  const ab = S.awsBill;
  const head = `<div class="panel-head"><div class="panel-title">${ico('cloud')} AWS 真实账单 · Cost Explorer</div>
    <div class="panel-sub">直接读 AWS 账单接口，不经模拟</div></div>`;
  if (!ab) {
    return `<div class="panel" style="margin-top:16px">${head}
      <div class="panel-body"><div style="display:flex;align-items:center;gap:12px">
        <span style="color:var(--muted);font-size:12px">面板里的月度支出目前是演示数据。点右侧按钮从 AWS 拉真实账单（需要本机 <code class="code">aws login</code> 已登录）。</span>
        <div style="flex:1"></div>
        <button class="btn sm" id="aws-bill-load">拉取真实账单</button>
      </div></div></div>`;
  }
  if (ab.loading) {
    return `<div class="panel" style="margin-top:16px">${head}<div class="panel-body"><div class="empty">正在调用 Cost Explorer…</div></div></div>`;
  }
  if (ab.error) {
    return `<div class="panel" style="margin-top:16px">${head}
      <div class="panel-body"><div style="display:flex;align-items:center;gap:12px">
        <span style="color:#ff9aa3;font-size:12px">${esc(ab.error)}</span><div style="flex:1"></div>
        <button class="btn sm" id="aws-bill-load">重试</button></div></div></div>`;
  }

  const usd2 = (v) => '$' + Number(v || 0).toFixed(2);
  const cell = (label, value, note, color) => `
    <div><div class="kpi-label">${label}</div>
      <div style="font-size:23px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:-.4px;${color ? `color:${color};` : ''}">${value}</div>
      <div style="color:var(--dim);font-size:10.5px;margin-top:2px;min-height:13px">${note || ''}</div></div>`;

  const rows = (ab.byService || []).slice(0, 8).map((x) => `
    <div style="display:flex;justify-content:space-between;font-size:12px;padding:5px 0;border-bottom:1px solid var(--line-soft)">
      <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.service)}</span>
      <span style="font-variant-numeric:tabular-nums;color:var(--text-2)">${usd2(x.amount)}</span></div>`).join('');

  const items = ab.creditItems || [];
  const creditLine = ab.creditBalance == null
    ? `<span style="color:#ff9aa3">抵扣金读取失败：${esc(ab.creditError || '未知错误')}</span>`
    : `剩余抵扣金 <b style="color:var(--text-1)">${usd2(ab.creditBalance)}</b>`;
  const creditDetail = items.length
    ? ` · ${items.length} 张可用，最近到期 ${esc(items[0].endDate || '—')}（${esc(items[0].description)} 余 ${usd2(items[0].remaining)}）`
    : '';

  // 预算进度条
  const budgetBar = (() => {
    const b = ab.budget;
    if (!b || !b.limit) return '';
    const pct = Math.min(100, Math.max(0, b.pct || 0));
    const color = pct >= 90 ? PAL.red : pct >= 70 ? PAL.amber : PAL.green;
    return `<div style="margin:0 0 14px">
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--dim);margin-bottom:5px">
        <span>预算「${esc(b.name)}」· 已用 ${usd2(b.actual)} / ${usd2(b.limit)}</span>
        <span>${b.pct != null ? b.pct + '%' : ''} · 预测月末 ${usd2(b.forecast)}</span>
      </div>
      <div style="height:6px;border-radius:3px;background:var(--line-soft);overflow:hidden">
        <div style="width:${pct}%;height:100%;background:${color};border-radius:3px"></div>
      </div></div>`;
  })();

  // 三列：按服务 / 按区域 / 按用量类型（都带真实数量）
  const colHead = (t) => `<div style="font-size:10.5px;letter-spacing:.4px;text-transform:uppercase;color:var(--dim);margin-bottom:6px">${t}</div>`;
  const rowLine = (name, right, sub) => `
    <div style="display:flex;justify-content:space-between;gap:8px;font-size:11.5px;padding:4px 0;border-bottom:1px solid var(--line-soft)">
      <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(name)}">${esc(name)}${sub ? `<span style="color:var(--dim);font-size:10px"> ${esc(sub)}</span>` : ''}</span>
      <span style="font-variant-numeric:tabular-nums;color:var(--text-2);white-space:nowrap">${right}</span></div>`;

  const svcCol = rows || '<div class="empty" style="padding:8px 0">本月尚无费用</div>';
  const regionCol = (ab.byRegion || []).length
    ? ab.byRegion.map((r) => rowLine(r.region === 'NoRegion' ? '全球/无区域' : r.region, usd2(r.amount))).join('')
    : '<div class="empty" style="padding:8px 0">无区域数据</div>';
  // 全局服务（Cost Explorer 的 API 请求费、IAM、Route 53 等）都记账在 us-east-1，
  // 这里容易误会成「在 us-east-1 又部署了东西」，所以单独提示
  const regionHint = `<div style="font-size:10.5px;color:var(--dim);line-height:1.6;margin-top:8px">
    全局服务（Cost Explorer API 请求费、IAM、Route&nbsp;53 等）统一记账在 <span class="code">us-east-1</span>，
    不代表你在那个区域有实例 —— 要看实例实际在哪个区域，去「云主机」页。</div>`;
  const usageCol = (ab.usageTop || []).length
    ? ab.usageTop.map((u) => rowLine(
      u.type,
      usd2(u.amount),
      u.qty != null ? `${u.qty} ${u.unit}` : ''
    )).join('')
    : '<div class="empty" style="padding:8px 0">无用量数据</div>';

  // Free Tier 额度使用率
  const freeTierBox = (ab.freeTier || []).length
    ? `<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">
        ${colHead('Free Tier 额度')}
        ${ab.freeTier.map((f) => {
          const pct = Math.min(100, (f.actual / f.limit) * 100);
          const color = pct >= 90 ? PAL.red : pct >= 70 ? PAL.amber : PAL.green;
          return `<div style="display:flex;align-items:center;gap:10px;font-size:11.5px;padding:3px 0">
            <span style="width:170px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(f.usageType)}">${esc(f.service)}</span>
            <div style="flex:1;height:4px;border-radius:2px;background:var(--line-soft);overflow:hidden">
              <div style="width:${pct}%;height:100%;background:${color}"></div></div>
            <span style="font-variant-numeric:tabular-nums;color:var(--text-2);white-space:nowrap">${f.actual} / ${f.limit} ${esc(f.unit)}</span>
          </div>`;
        }).join('')}
      </div>`
    : '';

  const cacheNote = ab.cached
    ? ` · <span title="AWS 费用数据本身有几小时延迟，短时间重复查询没有意义">缓存 ${ab.cacheAgeSec}s 前</span>`
    : '';

  return `<div class="panel" style="margin-top:16px">${head}
    <div class="panel-body">
      <div style="display:flex;gap:30px;align-items:flex-end;margin-bottom:14px;flex-wrap:wrap">
        ${cell('本月消耗（抵扣前）', usd2(ab.gross))}
        ${cell('抵扣金抵扣', '-' + usd2(ab.creditUsed), '', PAL.green)}
        ${cell('实际支出', usd2(ab.net))}
        ${cell('预测月末', usd2(ab.forecast), ab.forecastSource === 'cost-explorer' ? 'Cost Explorer 预测' : '按日均线性外推')}
        <div style="flex:1"></div><button class="btn sm" id="aws-bill-load">刷新</button>
      </div>
      <div style="font-size:11.5px;color:var(--dim);margin-bottom:14px">${creditLine}${creditDetail} · 更新于 ${hhmm(ab.updatedAt)}${cacheNote}</div>
      <div style="font-size:10.5px;color:var(--dim);opacity:.85;margin:-6px 0 14px;line-height:1.6">
        Cost Explorer <b>API 按请求计费</b>（$0.01/次，一次全量回源约 6 次），控制台看是不花钱的。
        账单数据本身每天只更新数次，所以这里缓存 6 小时；要立刻看最新点「刷新」。
      </div>
      ${budgetBar}
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:24px">
        <div>${colHead('按服务')}${svcCol}</div>
        <div>${colHead('按区域')}${regionCol}${regionHint}</div>
        <div>${colHead('用量明细（数量 / 花费）')}${usageCol}</div>
      </div>
      ${freeTierBox}
    </div></div>`;
}

/* AWS 真实账单（Cost Explorer） */
async function loadAwsBill(force) {
  S.awsBill = { loading: true };
  render();
  try {
    const r = await api('/api/aws/billing' + (force ? '?force=1' : ''));
    S.awsBill = r;
  } catch (e) { S.awsBill = { error: e.message }; }
  render();
}

/* Kaggle 算力配额 + notebook（kaggle quota / kernels list） */
async function loadKaggle(force) {
  try {
    const r = await api('/api/kaggle/overview' + (force ? '?force=1' : ''));
    S.kaggle = r;
  } catch (e) { S.kaggle = { ok: false, error: e.message }; }
  render();
}

async function loadColab(force) {
  try {
    const r = await api('/api/colab/overview' + (force ? '?force=1' : ''));
    S.colab = r;
  } catch (e) { S.colab = { ok: false, code: 'CLIENT', error: e.message }; }
  render();
}

/* RunPod：没 Key 时也探一次，卡片会直接给出填 Key 的位置 */
async function loadRunpod(force) {
  try {
    const r = await api('/api/runpod/overview' + (force ? '?force=1' : ''));
    S.runpod = r;
  } catch (e) { S.runpod = { ok: false, code: 'CLIENT', error: e.message }; }
  render();
}

/* 保存 RunPod Key（写本机文件），成功后立刻回源一次 */
async function saveRunpodKey() {
  const el = $('#runpod-key');
  const key = (el && el.value || S.runpodKeyDraft || '').trim();
  if (!key) { alert('先粘贴 API Key'); return; }
  S.runpodKeyDraft = key;
  try {
    const r = await api('/api/runpod/key', { method: 'POST', body: JSON.stringify({ key }) });
    S.runpod = r;
    if (r.ok) S.runpodKeyDraft = '';
  } catch (e) { S.runpod = { ok: false, code: 'CLIENT', error: e.message }; }
  render();
}

/* ---------------- 视图：告警 ---------------- */
function renderAlerts() {
  const st = S.state;
  if (!st) return '';
  const all = st.alerts;
  const danger = all.filter((a) => a.level === 'danger');
  const warn = all.filter((a) => a.level === 'warn');
  const info = all.filter((a) => a.level === 'info' || a.level === 'ok');
  const counts = { all: all.length, danger: danger.length, warn: warn.length, info: info.length };

  const kpi = `<div class="grid kpi-row">
    <div class="panel kpi"><div class="kpi-label">${ico('bell')} 严重</div>
      <div class="kpi-value" style="color:${danger.length ? '#ff9aa3' : 'var(--text)'}">${danger.length}</div>
      <div class="kpi-meta">需要立即处理</div></div>
    <div class="panel kpi"><div class="kpi-label">${ico('pulse')} 警告</div>
      <div class="kpi-value" style="color:${warn.length ? '#ffcf7a' : 'var(--text)'}">${warn.length}</div>
      <div class="kpi-meta">资源水位 / 预算接近阈值</div></div>
    <div class="panel kpi"><div class="kpi-label">${ico('cloud')} 通知</div>
      <div class="kpi-value">${info.length}</div>
      <div class="kpi-meta">历史事件与已完成动作</div></div>
    <div class="panel kpi"><div class="kpi-label">${ico('server')} 监控覆盖</div>
      <div class="kpi-value">${st.hosts.filter((h) => h.metrics).length}<small>/ ${st.hosts.length}</small></div>
      <div class="kpi-meta">有指标数据的主机 · 平均 CPU ${pct(st.summary.cpuAvg)}</div></div>
  </div>`;

  const chips = [['all', '全部'], ['danger', '严重'], ['warn', '警告'], ['info', '通知']].map(([k, label]) =>
    `<button class="chip ${S.alertFilter === k ? 'active' : ''}" data-alevel="${k}">${label}<span class="c">${counts[k]}</span></button>`).join('');
  const list = S.alertFilter === 'all' ? all : S.alertFilter === 'info' ? info : all.filter((a) => a.level === S.alertFilter);

  const rows = list.map((a) => {
    const h = a.hostId ? st.hosts.find((x) => x.id === a.hostId) : null;
    return `<div class="alert-item" ${a.hostId ? `data-host="${a.hostId}" style="cursor:pointer"` : ''}>
      <div class="alert-ico ${a.level}">${a.level === 'ok' ? '✓' : a.level === 'info' ? 'i' : '!'}</div>
      <div style="flex:1;min-width:0">
        <div class="alert-title">${esc(a.title)} ${h ? `<span class="tag">${esc(h.name)}</span>` : ''}</div>
        <div class="alert-detail">${esc(a.detail)}</div>
      </div>
      <div class="alert-time" style="align-self:center">${fmtAgo(a.at)}</div>
    </div>`;
  }).join('');

  const maxCpu = Math.max(0, ...st.hosts.map((h) => (h.metrics ? h.metrics.cpu : 0)));
  const maxMem = Math.max(0, ...st.hosts.map((h) => (h.metrics ? h.metrics.mem : 0)));
  const maxDisk = Math.max(0, ...st.hosts.map((h) => (h.metrics ? h.metrics.disk : 0)));
  const rules = [
    { name: 'CPU 使用率', rule: '> 85%', now: maxCpu, unit: '%', fire: maxCpu > 85 },
    { name: '内存占用', rule: '> 92%', now: maxMem, unit: '%', fire: maxMem > 92 },
    { name: '磁盘占用', rule: '> 88%', now: maxDisk, unit: '%', fire: maxDisk > 88 },
    { name: '主机连通性', rule: 'SSH 探测失败', now: st.hosts.filter((h) => h.status === 'offline').length, unit: ' 台失联', dec: 0, fire: st.hosts.some((h) => h.status === 'offline') },
    { name: '服务商预算', rule: '≥ ' + st.settings.budgetAlertPct + '% 预算', now: Math.max(0, ...st.providers.map((p) => (p.budget ? (p.spend / p.budget) * 100 : 0))), unit: '%', fire: st.providers.some((p) => p.budget && p.spend / p.budget * 100 >= st.settings.budgetAlertPct) },
    { name: '免费配额', rule: '≥ 80% 额度', now: st.quota.kaggle ? (st.quota.kaggle.used / st.quota.kaggle.limit) * 100 : 0, unit: '%', fire: st.quota.kaggle && st.quota.kaggle.used / st.quota.kaggle.limit >= 0.8 }
  ];

  const topHosts = [...st.hosts].filter((h) => h.metrics).sort((a, b) => b.metrics.cpu - a.metrics.cpu).slice(0, 5);
  const topRows = topHosts.map((h) => {
    const p = prov(h.providerId);
    const m = h.metrics;
    return `<tr data-host="${h.id}">
      <td><div class="host-cell"><div class="host-avatar" style="background:linear-gradient(145deg,${p.color},${p.color}99);width:26px;height:26px;border-radius:8px;font-size:10px">${esc(p.short)}</div>
        <div><div class="host-name">${esc(h.name)}</div><div class="host-meta">${esc(h.region)}</div></div></div></td>
      <td style="width:100px">${meter('CPU', m.cpu)}</td>
      <td style="width:100px">${meter('MEM', m.mem)}</td>
      <td style="width:100px">${meter('DISK', m.disk, '%', 80, 90)}</td>
    </tr>`;
  }).join('');

  const awsCard = awsBillCard();

  return `${kpi}${awsCard}
  <div class="cols-2" style="margin-top:16px">
    <div class="stack">
      <div class="panel">
        <div class="filter-bar" style="margin:0;padding:12px 18px 10px;border-bottom:1px solid var(--line-soft)">${chips}<div class="filter-spacer"></div>
          <span class="panel-sub">每 3 秒重新评估</span></div>
        <div class="panel-body flush">${rows || '<div class="empty">没有该级别的告警</div>'}</div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('pulse')} 资源水位 TOP 5</div><div class="panel-sub">按 CPU 排序</div></div>
        <div class="panel-body flush" style="overflow-x:auto">
          <table class="tbl"><thead><tr><th>主机</th><th>CPU</th><th>内存</th><th>磁盘</th></tr></thead>
          <tbody>${topRows}</tbody></table>
        </div>
      </div>
    </div>
    <div class="stack">
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('settings')} 告警规则</div><div class="panel-sub">当前最大值</div></div>
        <div class="panel-body flush">
          ${rules.map((r) => `<div style="display:flex;align-items:center;gap:10px;padding:10px 18px;border-bottom:1px solid rgba(29,44,69,.5)">
            <i style="width:7px;height:7px;border-radius:50%;flex:none;background:${r.fire ? PAL.amber : PAL.green};box-shadow:0 0 0 3px ${r.fire ? 'rgba(255,176,32,.15)' : 'rgba(47,216,160,.12)'}"></i>
            <div style="flex:1"><div style="font-size:12.5px">${r.name}</div><div style="font-size:11px;color:var(--dim)">触发条件 ${r.rule}</div></div>
            <div style="font-size:12px;font-variant-numeric:tabular-nums;color:${r.fire ? '#ffcf7a' : 'var(--text-2)'}">${r.now.toFixed(r.dec ?? 1)}${r.unit}</div>
          </div>`).join('')}
        </div>
        <div style="padding:12px 18px;font-size:11px;color:var(--dim)">阈值可在「设置」中调整预算告警比例；CPU / 内存 / 磁盘阈值为默认值。</div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('terminal')} 事件流</div></div>
        <div class="panel-body flush">
          ${all.slice(0, 4).map((a) => `<div class="alert-item" style="padding:10px 18px">
            <div class="alert-ico ${a.level}" style="width:22px;height:22px;border-radius:6px;font-size:11px">${a.level === 'ok' ? '✓' : a.level === 'info' ? 'i' : '!'}</div>
            <div><div class="alert-title" style="font-size:12px">${esc(a.title)}</div><div class="alert-time">${fmtAgo(a.at)}</div></div>
          </div>`).join('')}
        </div>
      </div>
    </div>
  </div>`;
}

/* ---------------- 视图：设置 ---------------- */
function renderSettings() {
  const st = S.state;
  if (!st) return '';
  const s = st.settings;
  return `<div class="cols-2">
    <div class="stack">
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('terminal')} 采集方式</div><div class="panel-sub">真实指标 or 模拟</div></div>
        <div class="panel-body flush">
          <div class="setting-row">
            <div><div class="setting-name">启用 SSH 自动采集</div>
              <div class="setting-desc">对标记为 SSH 采集的主机，后台每 ${s.probeIntervalSec}s 通过本机 OpenSSH 只读读取 /proc；InstaBox 主机则走官方 CLI 的 exec 通道。关闭时不发起任何外部连接。</div></div>
            <button class="switch ${s.autoProbe ? 'on' : ''}" data-toggle="autoProbe"></button>
          </div>
          <div class="setting-row">
            <div><div class="setting-name">采集间隔</div><div class="setting-desc">间隔越短越实时，但会给远端带来更多 SSH 连接。</div></div>
            <select class="select" data-setting="probeIntervalSec">
              ${[15, 30, 45, 60, 120].map((v) => `<option value="${v}" ${s.probeIntervalSec === v ? 'selected' : ''}>${v} 秒</option>`).join('')}
            </select>
          </div>
          <div class="setting-row">
            <div><div class="setting-name">预算告警阈值</div><div class="setting-desc">单个服务商支出达到预算的该比例时产生告警。</div></div>
            <select class="select" data-setting="budgetAlertPct">
              ${[50, 60, 70, 80, 90, 95].map((v) => `<option value="${v}" ${s.budgetAlertPct === v ? 'selected' : ''}>${v}%</option>`).join('')}
            </select>
          </div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('wallet')} 月度预算</div><div class="panel-sub">USD · 0 表示免费额度</div></div>
        <div class="budget-grid">
          ${st.providers.map((p) => `<div class="budget-card">
            <div class="budget-top"><i style="width:8px;height:8px;border-radius:50%;background:${p.color}"></i>${esc(p.name)}</div>
            <div class="budget-input"><span>$</span><input type="number" min="0" step="5" value="${st.budgets[p.id] || 0}" data-budget="${p.id}" /></div>
            <div class="budget-line"><span>已用 ${money(p.spend)}</span><span>${p.budget > 0 ? ((p.spend / p.budget) * 100).toFixed(0) + '%' : '免费'}</span></div>
          </div>`).join('')}
        </div>
        <div style="padding:0 18px 16px;display:flex;justify-content:flex-end;gap:8px">
          <button class="btn primary" id="save-budgets">保存预算</button>
        </div>
      </div>
    </div>
    <div class="stack">
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('cloud')} 数据与安全</div></div>
        <div class="panel-body" style="display:grid;gap:12px">
          <dl class="kv">
            <dt>数据文件</dt><dd><span class="code">data/store.json</span></dd>
            <dt>存储位置</dt><dd>本机磁盘，不上传任何云端</dd>
            <dt>凭据</dt><dd>不保存任何云平台密钥；SSH 走你已有的 <span class="code">~/.ssh/config</span> 与免密登录</dd>
            <dt>采集权限</dt><dd>只读：hostname / os-release / proc / df / ps，不执行写操作</dd>
            <dt>动作</dt><dd>开机 / 停机按钮仅改变本地状态标记，不会真的调用云 API</dd>
          </dl>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn">${ico('terminal')} 打开 SSH 配置说明</button>
            <a class="btn" href="/api/state" target="_blank">${ico('ext')} 查看原始 API</a>
          </div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('ext')} 数据备份</div></div>
        <div class="panel-body" style="display:grid;gap:10px">
          <div class="setting-desc">主机清单与账单只存在本机 <span class="code">data/store.json</span>，不做任何云端同步。建议在改配置、迁机器前先导出一份。</div>
          <a class="btn" href="/api/backup" download>${ico('ext')} 导出当前数据（JSON）</a>
          <div class="setting-desc" style="font-size:11px;opacity:.75">「重置为演示数据」的入口已移除 —— 它会抹掉全部真实主机且无法撤销。确需重置请在命令行设置 <span class="code">CLOUDOPS_ALLOW_RESET=1</span> 后重启服务，服务会自动留一份备份。</div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div class="panel-title">${ico('settings')} 关于</div></div>
        <div class="panel-body" style="font-size:12px;color:var(--muted);display:grid;gap:6px">
          <div>CloudDeck v1.0 · 零外部依赖的多云主机控制台</div>
          <div>四种采集方式：SSH 只读、InstaBox CLI、AWS API、模拟数据。未接入的主机在列表里带「模拟」角标，曲线是虚线。</div>
        </div>
      </div>
    </div>
  </div>`;
}

/* ---------------- 渲染调度 ---------------- */
function render() {
  const view = $('#view');
  // 正在输入框里打字时不要重绘（每 3 秒一次的全量重绘会把焦点和内容冲掉）
  const ae = document.activeElement;
  if (ae && view.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
  const scrollTop = view.scrollTop;
  let html = '';
  if (S.view === 'overview') html = renderOverview();
  else if (S.view === 'hosts') html = renderHosts();
  else if (S.view === 'billing') html = renderBilling();
  else if (S.view === 'alerts') html = renderAlerts();
  else if (S.view === 'settings') html = renderSettings();
  view.innerHTML = html;
  view.scrollTop = scrollTop;

  if (S.view === 'billing' && S.billing) {
    const d = (S.awsBill && Array.isArray(S.awsBill.daily) && S.awsBill.daily.length) ? S.awsBill.daily : S.billing.trend;
    lineChart($('#billing-chart'), [{ name: '日支出', color: PAL.blue, data: d.map((x) => ({ t: new Date(x.date + 'T00:00:00').getTime(), v: x.amount })) }], { height: 178, unit: '', dateAxis: true, yMax: Math.max(2, Math.ceil(Math.max(...d.map((x) => x.amount)) / 2) * 2) });
  }
  renderChrome();
}

async function refreshState() {
  if (S.loading) return;
  S.loading = true;
  try {
    S.state = await api('/api/state');
    render();
    if (S.drawerId) await refreshDrawer();
  } catch (e) {
    console.warn('刷新失败', e);
  } finally {
    S.loading = false;
  }
}

async function loadBilling() {
  try { S.billing = await api('/api/billing'); } catch (e) { /* ignore */ }
}

/* ---------------- 主机详情抽屉 ---------------- */
async function openDrawer(id) {
  S.drawerId = id;
  $('#drawer-mask').classList.add('show');
  $('#drawer').classList.add('show');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#drawer-body').innerHTML = '<div class="empty">加载中…</div>';
  try {
    S.drawerData = await api('/api/host/' + id);
    renderDrawer();
  } catch (e) {
    $('#drawer-body').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
  clearInterval(S.drawerTimer);
  S.drawerTimer = setInterval(refreshDrawer, 5000);
}

function closeDrawer() {
  S.drawerId = null; S.drawerData = null;
  clearInterval(S.drawerTimer);
  $('#drawer-mask').classList.remove('show');
  $('#drawer').classList.remove('show');
  $('#drawer').setAttribute('aria-hidden', 'true');
}

async function refreshDrawer() {
  if (!S.drawerId) return;
  try {
    const d = await api('/api/host/' + S.drawerId);
    S.drawerData = d;
    updateDrawer(d);
  } catch (e) { /* 静默 */ }
}

function renderDrawer() {
  const d = S.drawerData;
  if (!d) return;
  const p = prov(d.providerId);
  const st = STATUS[d.status];
  const m = d.metrics || {};
  const live = m.live || [];
  const hist = m.history || [];
  const lastProbe = d.lastProbe;
  const isSsh = d.mode !== 'mock';

  $('#drawer-body').innerHTML = `
  <div class="drawer-head">
    <div class="drawer-head-row">
      <div class="host-avatar" style="width:40px;height:40px;border-radius:12px;font-size:12px;background:linear-gradient(145deg,${p.color},${p.color}99)">${esc(p.short)}</div>
      <div style="flex:1;min-width:0">
        <div class="drawer-title">${esc(d.name)}${mockBadge(d)}</div>
        <div class="drawer-sub">
          <span class="status ${st.cls}"><i></i>${st.label}</span>
          <span>${esc(p.name)}</span>·<span>${esc(d.region)}</span>·<span>${esc(d.role || '—')}</span>·<span>${esc(modeLabel(d))}</span>
        </div>
      </div>
      <button class="btn ghost icon-only" id="drawer-close">${ico('close')}</button>
    </div>
    <div class="drawer-actions">
      <button class="btn ${isSsh ? 'primary' : ''} sm" id="btn-probe" ${isSsh ? '' : 'disabled title="仅 SSH / InstaBox / AWS 采集模式可实测"'}>${ico('terminal')} 实测连接</button>
      <button class="btn sm" id="btn-power">${ico('power')} ${d.status === 'stopped' ? '开机' : '停机'}</button>
      <button class="btn sm" id="btn-edit">${ico('settings')} 编辑</button>
      <button class="btn danger sm" id="btn-del">${ico('trash')} 移除</button>
    </div>
  </div>
  <div class="drawer-body">
    <div class="stat-tiles">
      <div class="tile"><div class="tile-l">CPU</div><div class="tile-v" id="d-cpu">${pct(m.cpu)}</div></div>
      <div class="tile"><div class="tile-l">内存</div><div class="tile-v" id="d-mem">${pct(m.mem)}</div></div>
      <div class="tile"><div class="tile-l">磁盘</div><div class="tile-v" id="d-disk">${pct(m.disk)}</div></div>
      <div class="tile"><div class="tile-l">负载</div><div class="tile-v" id="d-load">${m.load != null ? m.load.toFixed(2) : '—'}</div></div>
    </div>
    <div class="section-label">实时（最近 5 分钟） <span id="d-source" style="text-transform:none;letter-spacing:0;color:${realSrc(m.source) ? '#7ef0c6' : 'var(--dim)'}">${realSrc(m.source) ? '· 真实采集' + (m.source === 'instabox' ? '（InstaBox CLI）' : '') : '· 模拟数据'}</span></div>
    <div class="chart-wrap" id="d-live-chart" style="height:150px"></div>
    <div class="legend"><span><i style="background:${PAL.blue}"></i>CPU</span><span><i style="background:${PAL.violet}"></i>内存</span>
      <span style="margin-left:auto;color:var(--dim)">入网 <b id="d-netin" style="color:var(--text-2)">${(m.netIn || 0).toFixed(0)}</b> KB/s · 出网 <b id="d-netout" style="color:var(--text-2)">${(m.netOut || 0).toFixed(0)}</b> KB/s</span></div>

    <div class="section-label">24 小时趋势${realSrc(m.source) ? '<span style="text-transform:none;letter-spacing:0;color:var(--dim);font-weight:400"> · 采集开始前的历史段为模拟</span>' : ''}</div>
    <div class="chart-wrap" id="d-hist-chart" style="height:140px"></div>

    <div class="section-label">进程 TOP 5</div>
    <div id="d-procs"></div>

    <div class="section-label">规格与计费</div>
    <div class="cols-2" style="grid-template-columns:1fr 1fr;gap:14px">
      <dl class="kv">
        <dt>vCPU / 内存</dt><dd>${d.specs.vcpu} 核 / ${d.specs.ramGB} GB</dd>
        <dt>磁盘</dt><dd>${d.specs.diskGB} GB${lastProbe && lastProbe.scope === 'container'
          ? ' <span style="color:var(--dim)">· 沙箱内只看得到宿主机共享盘（当前 ' + pct(m.disk) + '），不是你的配额</span>'
          : (m.diskUsedGB ? ` · 已用 ${m.diskUsedGB} GB` : '')}</dd>
        <dt>GPU</dt><dd>${esc(d.specs.gpu || '无')}</dd>
        <dt>运行时长</dt><dd id="d-up">${fmtUptime(m.uptime)}</dd>
        <dt>地址</dt><dd>${esc(d.ip && d.ip !== '—' ? d.ip : d.sshAlias || '—')}</dd>
      </dl>
      <dl class="kv">
        <dt>计费单价</dt><dd>${d.costPerHour > 0 ? money(d.costPerHour, 4) + ' / 小时' : '免费额度'}</dd>
        <dt>本月成本</dt><dd>${money(d.cost.month)} <span style="color:var(--dim)">(${cny(d.cost.month)})</span></dd>
        <dt>日估</dt><dd>${money(d.cost.daily)}</dd>
        <dt>登记时间</dt><dd>${new Date(d.createdAt).toLocaleDateString('zh-CN')}</dd>
        <dt>标签</dt><dd>${(d.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join(' ') || '—'}</dd>
      </dl>
    </div>

    <div class="section-label">近 14 天成本</div>
    <div id="d-cost" style="display:flex;align-items:flex-end;gap:5px;height:56px">${(d.cost14 || []).map((c) => {
      const max = Math.max(0.01, ...(d.cost14 || []).map((x) => x.amount));
      const hgt = Math.max(2, (c.amount / max) * 50);
      return `<div title="${c.date} · ${money(c.amount)}" style="flex:1;height:${hgt}px;border-radius:3px 3px 0 0;background:linear-gradient(180deg,${PAL.blue},rgba(76,141,255,.25))"></div>`;
    }).join('')}</div>
    <div style="display:flex;justify-content:space-between;font-size:10px;color:var(--dim);margin-top:4px"><span>${(d.cost14 || [])[0]?.date.slice(5) || ''}</span><span>今天</span></div>

    ${d.note ? `<div class="section-label">备注</div><div style="font-size:12px;color:var(--text-2);line-height:1.6">${esc(d.note)}</div>` : ''}

    <div class="section-label">采集状态</div>
    <div class="probe-box" id="d-probe">${probeBoxHtml(lastProbe, d)}</div>
  </div>`;

  drawDrawerCharts();
  renderProcs();
  bindDrawer();
}

function probeBoxHtml(lp, d) {
  if (!lp) {
    if (d.mode === 'instabox') {
      return `<span style="color:var(--muted)">尚未采集。点击「实测连接」会通过 InstaBox CLI 在机器 ${esc(d.instaboxName || '—')} 上执行同一份只读脚本（免入站 IP，账号 ${esc(d.instaboxProfile || '默认')}）。</span>`;
    }
    return d.mode === 'ssh'
      ? `<span style="color:var(--muted)">尚未采集。点击「实测连接」会执行一次只读 SSH 采集（${esc(d.sshAlias || 'ssh 别名')}）。</span>`
      : `<span style="color:var(--muted)">当前为模拟数据模式。若要接真实指标，编辑主机并把采集方式改为 SSH 或 InstaBox CLI。</span>`;
  }
  if (lp.ok) {
    return `<div class="probe-ok">✓ 采集成功 · ${lp.durationMs} ms · ${fmtAgo(lp.at)}</div>
      <div style="margin-top:6px;color:var(--muted);display:grid;gap:3px;font-size:11px">
        <span>远端主机：<b style="color:var(--text-2)">${esc(lp.hostname || '—')}</b> · ${esc(lp.os || '—')}</span>
        <span>核心：${lp.cpus || '—'} · 内存 ${lp.memTotalGB || '—'} GB · 磁盘 ${lp.diskTotalGB || '—'} GB</span>
        <span>负载：${lp.load != null ? lp.load : '—'} · 运行 ${fmtUptime(lp.uptime)}</span>
        ${lp.scope === 'container' ? `<span style="color:var(--dim)">口径：cgroup 容器（CPU 配额 ${lp.cpuLimit || '—'} 核 / 内存上限 ${lp.memTotalGB || '—'} GB）；磁盘为宿主机共享视图，不是你的配额</span>` : ''}
      </div>`;
  }
  return `<div class="probe-fail">✗ 采集失败：${esc(lp.error || '未知错误')}</div>
    <div style="margin-top:6px;color:var(--dim);font-size:11px">已尝试别名 <span class="code">${esc(d.sshAlias || '—')}</span>，请确认 ~/.ssh/config 与免密登录，或主机是否已被回收。</div>`;
}

function drawDrawerCharts() {
  const d = S.drawerData;
  if (!d) return;
  const m = d.metrics || {};
  const live = (m.live || []).map((x) => ({ t: x.t, v: x.cpu }));
  const liveMem = (m.live || []).map((x) => ({ t: x.t, v: x.mem }));
  lineChart($('#d-live-chart'), [
    { name: 'CPU', color: PAL.blue, data: live },
    { name: '内存', color: PAL.violet, data: liveMem }
  ], { height: 150, yMax: 100 });
  const hist = (m.history || []).map((x) => ({ t: x.t, v: x.cpu }));
  const histMem = (m.history || []).map((x) => ({ t: x.t, v: x.mem }));
  lineChart($('#d-hist-chart'), [
    { name: 'CPU', color: PAL.blue, data: hist },
    { name: '内存', color: PAL.violet, data: histMem }
  ], { height: 140, yMax: 100 });
}

function renderProcs() {
  const d = S.drawerData;
  const el = $('#d-procs');
  if (!d || !el) return;
  const procs = (d.procs || []).slice(0, 5);
  el.innerHTML = procs.length ? procs.map((p) => `
    <div class="proc-row">
      <span class="proc-name">${esc(p.name)}</span>
      <div class="proc-bar"><b style="width:${Math.min(100, p.cpu)}%"></b></div>
      <span style="text-align:right;color:var(--muted);font-variant-numeric:tabular-nums;font-size:11.5px">${p.cpu.toFixed(1)}% / ${p.mem.toFixed(1)}%</span>
    </div>`).join('') : '<div class="empty" style="padding:14px 0">无进程数据</div>';
}

function updateDrawer(d) {
  const m = d.metrics || {};
  const map = { '#d-cpu': pct(m.cpu), '#d-mem': pct(m.mem), '#d-disk': pct(m.disk), '#d-load': m.load != null ? m.load.toFixed(2) : '—', '#d-up': fmtUptime(m.uptime) };
  for (const [sel, val] of Object.entries(map)) { const el = $(sel); if (el) el.textContent = val; }
  const ni = $('#d-netin'), no = $('#d-netout');
  if (ni) ni.textContent = (m.netIn || 0).toFixed(0);
  if (no) no.textContent = (m.netOut || 0).toFixed(0);
  const src = $('#d-source');
  if (src) {
    const real = realSrc(m.source);
    src.textContent = real ? '· 真实采集' + (m.source === 'instabox' ? '（InstaBox CLI）' : '') : '· 模拟数据';
    src.style.color = real ? '#7ef0c6' : 'var(--dim)';
  }
  const pb = $('#d-probe');
  if (pb) pb.innerHTML = probeBoxHtml(d.lastProbe, d);
  drawDrawerCharts();
  renderProcs();
}

function bindDrawer() {
  const d = S.drawerData;
  $('#drawer-close')?.addEventListener('click', closeDrawer);
  $('#btn-probe')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.innerHTML = `${ico('refresh')} 正在连接…`;
    try {
      const r = await api(`/api/host/${d.id}/probe`, { method: 'POST' });
      if (r.ok) toast(`采集成功 · ${r.hostname} · ${r.durationMs}ms`, 'ok');
      else toast('采集失败：' + r.error, 'err');
      await refreshDrawer();
    } catch (err) { toast(err.message, 'err'); }
    btn.disabled = false; btn.innerHTML = `${ico('terminal')} 实测连接`;
  });
  $('#btn-power')?.addEventListener('click', async () => {
    const action = d.status === 'stopped' ? 'start' : 'stop';
    try {
      await api(`/api/host/${d.id}/power`, { method: 'POST', body: JSON.stringify({ action }) });
      toast(action === 'stop' ? '已标记为停机（本地状态）' : '已标记为开机', 'ok');
      await refreshState(); await refreshDrawer();
    } catch (e) { toast(e.message, 'err'); }
  });
  $('#btn-edit')?.addEventListener('click', () => openModal(d));
  $('#btn-del')?.addEventListener('click', async () => {
    if (!confirm(`确定移除 ${d.name}？本地记录与账单将一并删除（不影响云端真实主机）。`)) return;
    try {
      await api('/api/hosts/' + d.id, { method: 'DELETE' });
      closeDrawer(); await refreshState(); toast('已移除', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  });
}

/* ---------------- 添加/编辑弹窗 ---------------- */
function openModal(host) {
  const st = S.state;
  const form = $('#host-form');
  $('#f-provider').innerHTML = st.providers.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  form.dataset.editId = host ? host.id : '';
  $('.modal-head h2').textContent = host ? '编辑主机 · ' + host.name : '登记一台云主机';
  form.reset();
  if (host) {
    form.providerId.value = host.providerId;
    form.name.value = host.name;
    form.region.value = host.region;
    form.role.value = host.role;
    form.mode.value = host.mode;
    form.sshAlias.value = host.sshAlias || '';
    if (form.instaboxName) form.instaboxName.value = host.instaboxName || '';
    if (form.instaboxProfile) form.instaboxProfile.value = host.instaboxProfile || '';
    form.vcpu.value = host.specs.vcpu;
    form.ramGB.value = host.specs.ramGB;
    form.diskGB.value = host.specs.diskGB;
    form.gpu.value = host.specs.gpu || '';
    form.costPerHour.value = host.costPerHour;
    form.tags.value = (host.tags || []).join(', ');
    form.note.value = host.note || '';
  } else {
    form.costPerHour.value = '0.012';
  }
  loadInstaboxAccounts(host && host.instaboxProfile);
  $('#modal-mask').classList.add('show');
  $('#modal').classList.add('show');
  $('#modal').setAttribute('aria-hidden', 'false');
}
function loadInstaboxAccounts(selected) {
  const sel = document.querySelector('#host-form [name=instaboxProfile]');
  if (!sel) return;
  const list = (S.state && S.state.instaboxAccounts) || [];
  if (!list.length) return;                       // 取不到就保留 HTML 里的静态选项
  const cur = selected !== undefined && selected !== null ? selected : sel.value;
  sel.innerHTML = list.map((a) =>
    `<option value="${esc(a.profile)}">${esc(a.label)}</option>`).join('');
  sel.value = list.some((a) => a.profile === cur) ? cur : '';
}

function closeModal() {
  $('#modal-mask').classList.remove('show');
  $('#modal').classList.remove('show');
  $('#modal').setAttribute('aria-hidden', 'true');
}

/* ---------------- 事件绑定 ---------------- */
function bindGlobal() {
  $('#nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item');
    if (btn) setView(btn.dataset.view);
  });

  $('#provider-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-provider]');
    if (!btn) return;
    S.filter.provider = S.filter.provider === btn.dataset.provider ? 'all' : btn.dataset.provider;
    if (S.view !== 'hosts') setView('hosts'); else render();
  });

  $('#view').addEventListener('click', (e) => {
    const hostEl = e.target.closest('[data-host]');
    if (hostEl) { openDrawer(hostEl.dataset.host); return; }
    const pcard = e.target.closest('[data-provider]');
    if (pcard) { S.filter.provider = pcard.dataset.provider; setView('hosts'); return; }
    const chip = e.target.closest('[data-status]');
    if (chip) { S.filter.status = chip.dataset.status; render(); return; }
    const srcChip = e.target.closest('[data-source]');
    if (srcChip) { S.filter.source = srcChip.dataset.source; render(); return; }
    if (e.target.closest('#aws-bill-load')) { loadAwsBill(true); return; }
    if (e.target.closest('#kaggle-load')) { loadKaggle(true); return; }
    if (e.target.closest('#colab-load')) { loadColab(true); return; }
    if (e.target.closest('#runpod-load')) { loadRunpod(true); return; }
    if (e.target.closest('#runpod-save')) { saveRunpodKey(); return; }
    const alevel = e.target.closest('[data-alevel]');
    if (alevel) { S.alertFilter = alevel.dataset.alevel; render(); return; }
    const goto = e.target.closest('[data-goto]');
    if (goto) { setView(goto.dataset.goto); return; }
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const key = toggle.dataset.toggle;
      api('/api/settings', { method: 'POST', body: JSON.stringify({ [key]: !S.state.settings[key] }) })
        .then((s) => { S.state.settings = s; render(); toast(key === 'autoProbe' ? (s.autoProbe ? '已开启 SSH 自动采集' : '已关闭自动采集') : '已更新', 'ok'); })
        .catch((err) => toast(err.message, 'err'));
      return;
    }
    const saveBtn = e.target.closest('#save-budgets');
    if (saveBtn) {
      const payload = {};
      $$('[data-budget]').forEach((i) => (payload[i.dataset.budget] = Number(i.value) || 0));
      api('/api/budgets', { method: 'POST', body: JSON.stringify(payload) })
        .then(() => refreshState().then(() => toast('预算已保存', 'ok')))
        .catch((err) => toast(err.message, 'err'));
      return;
    }
    if (e.target.closest('.btn') && e.target.textContent.includes('SSH 配置说明')) {
      toast('编辑 ~/.ssh/config 增加 Host 别名，并 ssh-copy-id 配置免密；主机的「SSH 别名」填该 Host 名即可。');
    }
  });

  $('#view').addEventListener('change', (e) => {
    const sel = e.target;
    if (sel.id === 'filter-provider') { S.filter.provider = sel.value; render(); }
    if (sel.dataset && sel.dataset.setting) {
      const key = sel.dataset.setting;
      const val = key === 'probeIntervalSec' ? Number(sel.value) : Number(sel.value);
      api('/api/settings', { method: 'POST', body: JSON.stringify({ [key]: val }) })
        .then((s) => { S.state.settings = s; toast('已更新', 'ok'); }).catch((err) => toast(err.message, 'err'));
    }
  });

  $('#global-search').addEventListener('input', (e) => {
    S.filter.q = e.target.value;
    if (S.view !== 'hosts' && S.filter.q) setView('hosts');
    else render();
  });

  // RunPod 卡片里的 Key 输入框：3 秒全量重绘会冲掉输入内容，所以边打边存草稿
  $('#view').addEventListener('input', (e) => {
    if (e.target.id === 'runpod-key') S.runpodKeyDraft = e.target.value;
  });

  $('#btn-refresh').addEventListener('click', async () => {
    const btn = $('#btn-refresh');
    btn.style.transform = 'rotate(360deg)';
    btn.style.transition = 'transform .6s';
    await loadBilling(); await refreshState();
    setTimeout(() => { btn.style.transform = ''; btn.style.transition = ''; }, 620);
  });

  $('#btn-add').addEventListener('click', () => openModal(null));
  $('#btn-aws')?.addEventListener('click', openAws);
  $('#aws-close')?.addEventListener('click', closeAws);
  $('#aws-mask')?.addEventListener('click', closeAws);
  $('#aws-scan')?.addEventListener('click', awsScan);
  $('#aws-import')?.addEventListener('click', awsImport);
  $('#aws-status')?.addEventListener('click', (e) => { if (e.target.closest('button')) awsCheck(); });
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-mask').addEventListener('click', closeModal);
  $('#drawer-mask').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeModal(); if (S.drawerId) closeDrawer(); }
  });

  $('#host-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const payload = Object.fromEntries(new FormData(form).entries());
    const editId = form.dataset.editId;
    try {
      if (editId) {
        await api('/api/hosts/' + editId, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('已保存修改', 'ok');
        closeModal();
        await refreshState();
        if (S.drawerId === editId) await refreshDrawer();
      } else {
        const created = await api('/api/hosts', { method: 'POST', body: JSON.stringify(payload) });
        toast(`已登记 ${created.name}`, 'ok');
        closeModal();
        await refreshState();
      }
    } catch (err) { toast(err.message, 'err'); }
  });

  window.addEventListener('hashchange', () => {
    const v = location.hash.replace('#/', '') || 'overview';
    if (TITLES[v] && v !== S.view) setView(v, { fromHash: true });
  });

  let rt;
  window.addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(() => { if (S.view === 'billing') render(); if (S.drawerId) drawDrawerCharts(); }, 220);
  });
}

/* ---------------- 启动 ---------------- */
(async function boot() {
  bindGlobal();
  await loadBilling();
  await refreshState();
  const v = location.hash.replace('#/', '') || 'overview';
  setView(TITLES[v] ? v : 'overview', { fromHash: true });
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (S.view === 'billing' && Date.now() - (S._lastBilling || 0) > 25000) { S._lastBilling = Date.now(); loadBilling().then(() => render()); }
    refreshState();
  }, 3000);
})();
