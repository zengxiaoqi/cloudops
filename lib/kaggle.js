'use strict';
/**
 * Kaggle 采集层。
 *
 * 和 AWS / Altare / InstaBox 最大的不同：Kaggle 没有「主机」这个东西。
 * 它只提供 notebook 会话（CPU/GPU/TPU），跑完即销毁，没有可 SSH 的实例，
 * 也没有实时 CPU/内存指标可读。所以这里采集的是两样真实数据：
 *   1. 算力配额（GPU / TPU 每周小时数，kaggle quota）
 *   2. notebook 列表与运行状态（kaggle kernels list / status）
 *
 * 认证优先级（CLI 内部顺序）：access_token 文件 / 环境变量 > kaggle.json > OAuth credentials.json。
 * 当前用的是 OAuth：~/.kaggle/credentials.json 里的 refresh_token 会在 access token 过期时
 * 自动换新（access token 默认 3 小时），所以不需要人工换 token。
 * 旧的 KGAT_ token 已改名 access_token.disabled，避免它抢先被用上又先过期。
 */
const { execFile } = require('child_process');

const PY = process.env.KAGGLE_PYTHON || 'python';

/** 跑一条 kaggle CLI 命令，返回标准输出 */
function run(args, { timeout = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(PY, ['-m', 'kaggle', ...args], {
      timeout,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    }, (err, stdout, stderr) => {
      const out = (stdout || '').toString().trim();
      const errText = (stderr || '').toString().trim();
      if (err && err.code === 'ENOENT') {
        return reject(new Error(`没有找到 python（${PY}），无法调用 Kaggle CLI`));
      }
      if (err) {
        const all = errText + '\n' + out;
        if (/No module named kaggle|ModuleNotFoundError/i.test(all)) {
          return reject(new Error('未安装 kaggle CLI，请执行 `python -m pip install six kaggle`'));
        }
        if (/401|Unauthorized|Authentication required|introspect/i.test(all)) {
          return reject(new Error('Kaggle 凭据失效：refresh_token 可能已被吊销，执行 `kaggle auth login --force` 重新授权'));
        }
        if (/429|rate limited/i.test(all)) {
          return reject(new Error('Kaggle 接口限流，稍后再试'));
        }
        // 保留完整错误文本：CLI 只把有用的原因放在第一行，最后一行常是无关的提示
        const e2 = new Error(all.split('\n').filter(Boolean).pop() || err.message);
        e2.raw = all;
        return reject(e2);
      }
      resolve(out);
    });
  });
}

/** "8.53h" / "30.00h" → 数字小时 */
function hours(s) {
  const m = String(s || '').match(/([\d.]+)\s*([smhdw]?)/i);
  if (!m) return null;
  const v = Number(m[1]);
  const unit = (m[2] || 'h').toLowerCase();
  const mult = { s: 1 / 3600, m: 1 / 60, h: 1, d: 24, w: 168 }[unit] ?? 1;
  return +(v * mult).toFixed(2);
}

/** 极简 CSV 解析（支持双引号包裹与转义），kaggle --csv 的输出够用 */
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuote = false;
      } else field += c;
    } else if (c === '"') inQuote = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim()));
}

/** 账号与认证方式 */
async function status() {
  const out = { cli: true, auth: false, username: null, authMethod: null };
  try {
    const text = await run(['config', 'view'], { timeout: 20000 });
    const user = (text.match(/^-\s*username:\s*(.+)$/m) || [])[1];
    const method = (text.match(/^-\s*auth_method:\s*(.+)$/m) || [])[1];
    if (user && user.trim() && user.trim() !== 'None') {
      out.auth = true;
      out.username = user.trim();
    }
    out.authMethod = method ? method.trim() : null;
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/** 算力配额：GPU / TPU 每周小时数（真实接口 kaggle quota） */
async function quotas() {
  const text = await run(['quota', '--format', 'json'], { timeout: 30000 });
  const list = JSON.parse(text);
  return (list || []).map((q) => {
    const used = hours(q.used);
    const total = hours(q.total);
    return {
      resource: q.resource,
      usedH: used,
      remainingH: hours(q.remaining),
      totalH: total,
      pct: total > 0 && used != null ? +((used / total) * 100).toFixed(1) : null,
      refreshAt: q.refreshAt || null,
      unit: 'h'
    };
  });
}

/**
 * notebook 列表。kernels list 的 --csv 只给 ref/title/lastRunTime/totalVotes，
 * 运行状态要逐条 kernels status 查（数量少，可接受）。
 */
async function kernels(username, { limit = 12, withStatus = true } = {}) {
  const text = await run(['kernels', 'list', '--user', username, '--csv',
    '--page-size', String(limit)], { timeout: 45000 });
  const rows = parseCSV(text);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (name) => head.indexOf(name);
  const iRef = idx('ref'), iTitle = idx('title'), iTime = idx('lastruntime'), iVote = idx('totalvotes');

  const items = rows.slice(1).map((r) => ({
    ref: (r[iRef] || '').trim(),
    title: (iTitle >= 0 ? r[iTitle] : '').trim(),
    lastRunAt: (iTime >= 0 ? r[iTime] : '').trim().replace(' ', 'T').replace(/\.\d+$/, '') || null,
    votes: Number((iVote >= 0 ? r[iVote] : '0')) || 0,
    status: null
  })).filter((x) => x.ref);

  if (withStatus && items.length) {
    // Kaggle CLI 起进程本身就要 1-2s，全并发会被限流、串行又太慢，限制并发 3
    let cursor = 0;
    const worker = async () => {
      while (cursor < items.length) {
        const it = items[cursor++];
        try {
          const s = await run(['kernels', 'status', it.ref], { timeout: 25000 });
          // 典型输出：user/kernel has status "KernelWorkerStatus.COMPLETE"
          const m = s.match(/KernelWorkerStatus\.([A-Z_]+)/i);
          it.status = m ? m[1].toUpperCase() : (s.split(/\s+/).pop() || '').toUpperCase();
        } catch (e) {
          const msg = String((e && (e.message + ' ' + (e.raw || ''))) || '');
          // 404 = 这个 notebook 从来没有过运行会话（私有 / 从未 push 运行），不是接口坏了
          it.status = /404|Not Found|resource was not found/i.test(msg) ? 'NO_SESSION' : null;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
  }
  return items;
}

/** 面板用的一次性聚合（配额 + notebook + 认证） */
async function overview(opts = {}) {
  const st = await status();
  if (!st.auth) {
    return { ok: false, error: st.error || 'Kaggle 未认证：需要 ~/.kaggle/access_token 或 KAGGLE_API_TOKEN', ...st };
  }
  const result = { ok: true, username: st.username, authMethod: st.authMethod, quotas: [], kernels: [], errors: {} };
  const [q, k] = await Promise.allSettled([
    quotas(),
    kernels(st.username, { limit: opts.limit || 12 })
  ]);
  if (q.status === 'fulfilled') result.quotas = q.value;
  else result.errors.quotas = q.reason && q.reason.message;
  if (k.status === 'fulfilled') result.kernels = k.value;
  else result.errors.kernels = k.reason && k.reason.message;
  result.updatedAt = new Date().toISOString();
  return result;
}

module.exports = { status, quotas, kernels, overview, hours, parseCSV, run, PY };
