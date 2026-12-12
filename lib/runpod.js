/**
 * RunPod 采集器（GraphQL）
 *
 * 能拿到的真实数据：
 *   - 账户余额 clientBalance（美元）
 *   - 当前每小时花费 currentSpendPerHr
 *   - 机器配额 machineQuota
 *   - Pod 列表：id / 名称 / 状态 / 时费 / 宿主 / 运行时长
 *
 * 拿不到的：账单历史、按天用量（RunPod 只有 REST billing 与 GraphQL 的 basic 查询，
 * 账单明细要在控制台看；rest.runpod.io 在本机走代理 TLS 握手失败，所以只用 api.runpod.io/graphql）。
 *
 * 凭据：环境变量 RUNPOD_API_KEY，或 ~/.runpod/api_key（纯文本一行）
 * 控制台「设置 → API Keys」生成，形如 rpa_xxxx
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('./netproxy');

const API = 'https://api.runpod.io/graphql';
const KEY_PATH = path.join(os.homedir(), '.runpod', 'api_key');

function readKey() {
  const env = (process.env.RUNPOD_API_KEY || '').trim();
  if (env) return { key: env, source: 'env' };
  try {
    const k = fs.readFileSync(KEY_PATH, 'utf8').trim().split(/\r?\n/)[0].trim();
    if (k) return { key: k, source: KEY_PATH };
  } catch (_) { /* 没文件 */ }
  return null;
}

/** 写 key（前端「保存」按钮用），落 0600 */
function saveKey(key) {
  const k = String(key || '').trim();
  if (!k) throw new Error('Key 不能为空');
  fs.mkdirSync(path.dirname(KEY_PATH), { recursive: true });
  fs.writeFileSync(KEY_PATH, k + '\n', { mode: 0o600 });
  try { fs.chmodSync(KEY_PATH, 0o600); } catch (_) { /* Windows 忽略 */ }
  return KEY_PATH;
}

async function gql(query, key) {
  const r = await net.json(`${API}?api_key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query }),
    timeout: 25000
  });
  let data = r.data;
  if (!data && r.text) {
    // 偶发空 body / 非 JSON：把原文带回去便于定位
    const e = new Error('RunPod 返回非 JSON：' + String(r.text).slice(0, 160));
    e.code = 'BAD_RESPONSE';
    throw e;
  }
  return { status: r.status, body: data || {} };
}

/** 三级查询：字段不被支持就降级，尽量拿到余额和 Pod 基础信息 */
const QUERIES = [
  {
    tier: 'full',
    q: `query { myself { id clientBalance currentSpendPerHr machineQuota
      pods { id name desiredStatus costPerHr machine { podHostId } runtime { uptimeInSeconds } } } }`
  },
  {
    tier: 'mid',
    q: `query { myself { clientBalance currentSpendPerHr pods { id name desiredStatus costPerHr } } }`
  },
  {
    tier: 'min',
    q: `query { myself { clientBalance pods { id name desiredStatus } } }`
  }
];

function normalizePods(pods) {
  return (pods || []).map((p) => {
    const uptime = Number(p?.runtime?.uptimeInSeconds || 0);
    return {
      id: String(p.id || ''),
      name: String(p.name || p.id || ''),
      status: String(p.desiredStatus || p.status || '—').toUpperCase(),
      costPerHr: p.costPerHr != null ? Number(p.costPerHr) : null,
      host: p?.machine?.podHostId ? String(p.machine.podHostId) : '',
      uptimeSec: uptime || null
    };
  });
}

/**
 * @returns {Promise<{ok:boolean, code?:string, error?:string, hint?:string,
 *   balance?:number, spendPerHr?:number, machineQuota?:number,
 *   pods?:Array, podCount?:number, runningCount?:number,
 *   burnPerDay?:number, balanceDays?:number|null, tier?:string}>}
 */
async function overview() {
  const out = { ok: false, checkedAt: new Date().toISOString(), errors: {} };
  const cred = readKey();
  if (!cred) {
    out.code = 'NO_API_KEY';
    out.error = '没有 RunPod API Key';
    out.hint = '登录 runpod.io → Settings → API Keys → 新建一个，粘到下面这个位置保存即可。免费账号也能拿到余额和 Pod 列表。';
    out.keyPath = KEY_PATH;
    return out;
  }
  out.keySource = cred.source;

  let lastErr = null;
  for (const { tier, q } of QUERIES) {
    try {
      const { status, body } = await gql(q, cred.key);
      if (status === 401 || status === 403) {
        out.code = 'BAD_KEY';
        out.error = `RunPod 拒绝了这把 Key（HTTP ${status}）`;
        out.hint = '到 Settings → API Keys 确认 Key 未删除、没有多余空格换行。';
        return out;
      }
      if (status !== 200) {
        lastErr = new Error(`HTTP ${status}`);
        continue;
      }
      const gerrs = body.errors;
      if (gerrs && gerrs.length) {
        lastErr = new Error('GraphQL: ' + (gerrs[0] && (gerrs[0].message || JSON.stringify(gerrs[0]))));
        continue; // 字段不支持 → 降级
      }
      const me = body.data && body.data.myself;
      if (!me) {
        lastErr = new Error('返回里没有 myself 数据（Key 可能没有读权限）');
        continue;
      }
      const pods = normalizePods(me.pods);
      const balance = me.clientBalance != null ? Number(me.clientBalance) : null;
      const spend = me.currentSpendPerHr != null ? Number(me.currentSpendPerHr) : null;
      const burnPerDay = spend != null ? +(spend * 24).toFixed(2) : null;
      out.ok = true;
      out.tier = tier;
      out.balance = balance;
      out.spendPerHr = spend;
      out.machineQuota = me.machineQuota != null ? Number(me.machineQuota) : null;
      out.pods = pods;
      out.podCount = pods.length;
      out.runningCount = pods.filter((p) => /RUNNING|ACTIVE/.test(p.status)).length;
      out.burnPerDay = burnPerDay;
      out.balanceDays = balance != null && spend > 0 ? +(balance / (spend * 24)).toFixed(1) : null;
      return out;
    } catch (e) {
      lastErr = e;
      if (e.code === 'NETWORK') break;
    }
  }

  const msg = String((lastErr && lastErr.message) || '未知错误');
  if (/NETWORK|超时|timeout|CONNECT|SSL|TLS|curl/i.test(msg)) {
    out.code = 'NETWORK';
    out.error = msg;
    out.hint = '本机到 api.runpod.io 不通，通常在代理节点正常时就能通；可设 CLOUDOPS_PROXY 指定代理端口。';
  } else {
    out.code = 'QUERY_FAILED';
    out.error = msg;
    out.hint = 'RunPod GraphQL 可能改了字段。把这段错误发我，我调查询语句。';
  }
  return out;
}

module.exports = { overview, readKey, saveKey, KEY_PATH, API };
