/**
 * Google Colab 采集（官方 Colab API）
 *
 * Colab 在 2026-11 才上线官方 API：colaboratory.googleapis.com/v1beta
 *   GET /v1beta/{name=subscription}    订阅信息（Pro / Pro+ / 免费档）
 *   GET /v1beta/runtimes               分配给当前用户的运行时（型号、加速器、状态）
 *   GET /v1beta/runtimespecs           可选机型与资格
 * scope：https://www.googleapis.com/auth/colaboratory(.readonly)
 *
 * 与 Kaggle / AWS 的关键区别：
 *   1. Colab 没有「主机」和「配额小时数」接口——免费档不公布用量，Pro 的算力单元余额
 *      只出现在网页控制台，API 不返回。所以这里能监控的是「订阅档位 + 当前运行时」。
 *   2. 鉴权必须走 Google OAuth。本机没有 gcloud 时无法自动拿 token，
 *      所以支持两条凭据来源：环境变量 COLAB_ACCESS_TOKEN，或 gcloud ADC 文件。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('./netproxy');

const API = 'https://colaboratory.googleapis.com/v1beta';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/colaboratory.readonly';
const CREDS_PATH = path.join(os.homedir(), '.colab', 'oauth.json');
const ADC_PATH = path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json');

/** 读一个 {client_id, client_secret, refresh_token} 形式的凭据文件 */
function readCredsFile(file) {
  if (!fs.existsSync(file)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j.refresh_token ? j : null;
  } catch (_) { return null; }
}

/** 用 refresh_token 换 access token */
async function refresh(creds, source) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    refresh_token: creds.refresh_token
  }).toString();
  const r = await net.json(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    timeout: 20000
  });
  const j = r.data || {};
  if (r.status !== 200 || !j.access_token) {
    const e = new Error('刷新 Google access token 失败：' + (j.error_description || j.error || `HTTP ${r.status}`));
    e.code = 'TOKEN_REFRESH_FAILED';
    throw e;
  }
  return { token: j.access_token, source };
}

/** 拿一个可用 access token；返回 { token, source } 或抛错 */
async function accessToken() {
  const env = (process.env.COLAB_ACCESS_TOKEN || '').trim();
  if (env) return { token: env, source: 'env:COLAB_ACCESS_TOKEN' };

  // 优先自建 OAuth 客户端（~/.colab/oauth.json），可在独立 GCP 项目里启用 Colab API，
  // 不受 gcloud ADC 默认 quota project 的限制。
  const own = readCredsFile(CREDS_PATH);
  if (own) return refresh(own, 'oauth:' + CREDS_PATH);

  const adc = readCredsFile(ADC_PATH);
  if (adc) return refresh(adc, 'gcloud-adc');

  if (fs.existsSync(ADC_PATH) && !adc) {
    const e = new Error('ADC 是服务账号类型，无法访问 Colab（Colab 资源按用户归属）；请用 gcloud auth application-default login 重新登录');
    e.code = 'SERVICE_ACCOUNT_ADC';
    throw e;
  }
  const e = new Error('未找到 Colab 凭据：需要 COLAB_ACCESS_TOKEN 环境变量，或 ' + CREDS_PATH + '，或 gcloud ADC');
  e.code = 'NO_CREDENTIALS';
  throw e;
}

/** 调一个 Colab API 路径，返回解析后的 JSON */
async function call(token, endpoint) {
  const r = await net.json(API + endpoint, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    timeout: 25000
  });
  const text = r.text || '';
  const j = r.data;
  if (r.status < 200 || r.status >= 300) {
    const e = new Error((j && (j.error?.message || j.error)) || text.slice(0, 200) || `HTTP ${r.status}`);
    e.code = 'API_' + r.status;
    e.status = r.status;
    throw e;
  }
  return j || {};
}

/** 网络层错误识别：代理没把 Google 送出去时 netproxy 会抛 NETWORK / curl 各类错误码 */
function isNetworkError(e) {
  if (e && e.code === 'NETWORK') return true;
  const m = String((e && e.message) || '');
  return /fetch failed|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|timeout|socket|502|tunneling|CONNECT|请求失败/i.test(m);
}

/** 运行时归一化：字段名按官方 v1beta 可能存在差异，这里做保守读取 */
function normalizeRuntime(rt) {
  const s = rt.runtimeSpec || rt.spec || {};
  return {
    name: rt.name || '',
    id: String(rt.name || '').split('/').pop(),
    state: rt.state || rt.phase || '',
    machineType: s.machineType || (s.machineShape && s.machineShape.machineType) || '',
    accelerator: s.acceleratorType || rt.acceleratorType || '',
    acceleratorCount: s.acceleratorCount || rt.acceleratorCount || 0,
    shape: s.machineShape || null,
    idleTimeoutSec: rt.idleTimeout || rt.notebookRuntimeTemplateId ? rt.idleTimeout : rt.idleTimeout,
    createdAt: rt.createTime || '',
    updatedAt: rt.updateTime || '',
    raw: rt
  };
}

/** 订阅信息归一化，保留原始字段以便档位命名变化时不丢数据 */
function normalizeSubscription(sub) {
  const pick = (...keys) => {
    for (const k of keys) if (sub && sub[k] !== undefined && sub[k] !== null) return sub[k];
    return null;
  };
  return {
    name: pick('name') || '',
    tier: pick('tier', 'plan', 'subscriptionTier', 'type') || '',
    state: pick('state', 'status') || '',
    expirationTime: pick('expirationTime', 'expireTime') || '',
    raw: sub
  };
}

/**
 * 采集总览
 * @returns {Promise<object>} 成功：{ok:true, subscription, runtimes, ...}
 *                            失败：{ok:false, code, error, hint}
 */
async function overview() {
  const out = { ok: false, checkedAt: new Date().toISOString(), subscription: null, runtimes: [], errors: {} };

  let token, source;
  try {
    ({ token, source } = await accessToken());
    out.tokenSource = source;
  } catch (e) {
    out.code = e.code || 'AUTH_FAILED';
    out.error = e.message;
    out.hint = '跑一次授权（不用装 gcloud）：node cloudops/scripts/colab-auth.mjs --client-id <ID> --client-secret <SECRET>。需要在 GCP 启用 colaboratory.googleapis.com，并建「桌面应用」类型 OAuth 客户端拿 ID/SECRET。';
    return out;
  }

  const [sub, rts] = await Promise.allSettled([
    call(token, '/subscription'),
    call(token, '/runtimes')
  ]);

  if (sub.status === 'fulfilled') out.subscription = normalizeSubscription(sub.value || {});
  else {
    out.errors.subscription = String(sub.reason && sub.reason.message || sub.reason);
    if (sub.reason && sub.reason.status) out.errors.subscriptionHttp = sub.reason.status;
  }

  if (rts.status === 'fulfilled') out.runtimes = (rts.value.runtimes || []).map(normalizeRuntime);
  else {
    out.errors.runtimes = String(rts.reason && rts.reason.message || rts.reason);
    if (rts.reason && rts.reason.status) out.errors.runtimesHttp = rts.reason.status;
  }

  const firstErr = sub.status === 'rejected' ? sub.reason : (rts.status === 'rejected' ? rts.reason : null);
  if (firstErr) {
    out.ok = false;
    out.code = firstErr.code || 'API_FAILED';
    out.error = firstErr.message;
    const status = firstErr.status;
    if (isNetworkError(firstErr) || status === 502) {
      out.code = 'NETWORK';
      out.hint = '代理没把 Google 流量送出去（自动探测 10808/10809/7890/1080/8080 都没通）。可以显式指定：启动服务前设 CLOUDOPS_PROXY=http://127.0.0.1:<端口>';
    } else if (status === 403) {
      out.hint = '403：可能是 Colab API 未在凭据所属的 GCP 项目启用，或账号无权限。到 console.cloud.google.com 启用 colaboratory.googleapis.com。';
    } else if (status === 401) {
      out.hint = '401：token 失效或缺少 colaboratory scope，重新登录一次。';
    } else if (status === 404) {
      out.hint = '404：该账号可能未开通 Colab API（免费档可能不支持 programmatic 访问）。';
    }
  } else {
    out.ok = true;
  }
  return out;
}

module.exports = { overview, accessToken, isNetworkError, normalizeRuntime, normalizeSubscription, ADC_PATH, CREDS_PATH, SCOPE, API };
