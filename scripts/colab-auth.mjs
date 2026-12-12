#!/usr/bin/env node
/**
 * Colab OAuth 一键接入（零依赖，不需要装 gcloud）
 *
 * 作用：把 Google 账号换成 ~/.colab/oauth.json（{client_id, client_secret, refresh_token}），
 *      lib/colab.js 之后会自动用 refresh_token 续期，永不再手动登录。
 *
 * 前置（只需一次，在浏览器里点几下）：
 *   1. 有能访问 Google 的网络（本脚本会先自检，不通就直接告诉你）
 *   2. 建一个 GCP 项目 → 启用 API：colaboratory.googleapis.com
 *   3. 建 OAuth 客户端，类型选「桌面应用」，拿到 client_id + client_secret
 *      （桌面应用类型允许 http://127.0.0.1:<任意端口> 回跳，不用登记具体端口）
 *
 * 用法：
 *   node scripts/colab-auth.mjs --client-id xxx.apps.googleusercontent.com --client-secret yyy
 *   node scripts/colab-auth.mjs --client-id ... --client-secret ... --device   # 无浏览器/远程机器走设备码
 *   node scripts/colab-auth.mjs --refresh <refresh_token> --client-id ... --client-secret ...
 *   node scripts/colab-auth.mjs --check        # 只验证当前凭据 + 打印订阅/运行时
 */
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// 本机 Node fetch 不走系统代理，统一用 netproxy（内部走 curl + 自动探代理）
const net = require('../lib/netproxy.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CREDS_PATH = path.join(os.homedir(), '.colab', 'oauth.json');
const SCOPE = 'https://www.googleapis.com/auth/colaboratory.readonly';
const API = 'https://colaboratory.googleapis.com/v1beta';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEVICE_URL = 'https://oauth2.googleapis.com/device/code';
const PORTS = [8770, 8771, 8772, 8773];

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
};

const C = {
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  dim: (s) => `\x1b[90m${s}\x1b[0m`,
  b: (s) => `\x1b[1m${s}\x1b[0m`,
  y: (s) => `\x1b[33m${s}\x1b[0m`
};
const say = (...a) => console.log(...a);

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(q, (v) => { rl.close(); res(String(v).trim()); }));
}

function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* ---------------------------------------------------------------- 网络自检 */
async function preflight() {
  const targets = [
    ['accounts.google.com', 'https://accounts.google.com/gsi/style'],
    ['oauth2.googleapis.com', TOKEN_URL],
    ['colaboratory.googleapis.com', API + '/subscription']
  ];
  const rows = [];
  let allOk = true;
  for (const [name, url] of targets) {
    const t0 = Date.now();
    try {
      // 只要拿到 HTTP 状态码就算通（401/404 都说明代理把流量送到 Google 了）
      const r = await net.request(url, { timeout: 15000 });
      rows.push(`${C.ok('通')} ${name} ${C.dim(`HTTP ${r.status} · ${Date.now() - t0}ms · 经 ${r.via}`)}`);
    } catch (e) {
      allOk = false;
      rows.push(`${C.bad('不通')} ${name} ${C.dim(String(e.message || e).slice(0, 70))}`);
    }
  }
  say(C.dim('— 网络自检（自动探代理：10808/10809/7890/1080/8080 → env）—'));
  rows.forEach((r) => say('  ' + r));
  return allOk;
}

/* ------------------------------------------------------------ 写凭据 + 验证 */
function saveCreds(obj) {
  fs.mkdirSync(path.dirname(CREDS_PATH), { recursive: true });
  fs.writeFileSync(CREDS_PATH, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CREDS_PATH, 0o600); } catch (_) { /* Windows 上忽略 */ }
  say(C.ok('\n✓ 凭据已写入 ') + CREDS_PATH);
}

async function exchange(body) {
  const r = await net.json(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
    timeout: 25000
  });
  const j = r.data || {};
  if (r.status !== 200 || !j.access_token) {
    throw new Error('换取 token 失败：' + (j.error_description || j.error || `HTTP ${r.status}`));
  }
  return j;
}

async function verify(accessToken) {
  say(C.dim('\n— 验证 Colab API —'));
  const probe = async (ep) => {
    const r = await net.json(API + ep, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      timeout: 25000
    });
    return { status: r.status, body: r.data || {}, text: r.text };
  };

  for (const ep of ['/subscription', '/runtimes']) {
    try {
      const { status, body, text } = await probe(ep);
      if (status === 200) {
        const brief = ep === '/subscription'
          ? (body?.tier || body?.plan || body?.name || '已开通（字段待确认）')
          : `${(body?.runtimes || []).length} 个运行时`;
        say(`  ${C.ok('200')} ${ep} ${C.dim(brief)}`);
      } else {
        say(`  ${C.bad(status)} ${ep} ${C.dim((body?.error?.message || text || '').slice(0, 140))}`);
        if (status === 403) say(C.y('    → 该项目没启用 colaboratory.googleapis.com，去 console.cloud.google.com 启用'));
        if (status === 401) say(C.y('    → token 缺 colaboratory.readonly scope，重跑本脚本'));
        if (status === 404) say(C.y('    → 该账号/项目无 Colab API 权限（免费档可能不支持 programmatic 访问）'));
      }
    } catch (e) {
      say(`  ${C.bad('网络')} ${ep} ${C.dim(String(e.message || e).slice(0, 120))}`);
    }
  }
}

async function checkOnly() {
  if (!fs.existsSync(CREDS_PATH)) {
    say(C.bad('没有凭据：') + CREDS_PATH + C.dim('（先跑一次不带 --check 的接入）'));
    process.exit(1);
  }
  let creds;
  try { creds = JSON.parse(fs.readFileSync(CREDS_PATH, 'utf8')); } catch (e) {
    say(C.bad('凭据文件不是合法 JSON：') + e.message); process.exit(1);
  }
  if (!creds.refresh_token) { say(C.bad('凭据里没有 refresh_token')); process.exit(1); }
  try {
    const t = await exchange({
      grant_type: 'refresh_token',
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token
    });
    say(C.ok('✓ refresh_token 有效') + C.dim(`（access token 剩 ${t.expires_in}s）`));
    await verify(t.access_token);
  } catch (e) {
    say(C.bad('✗ ' + e.message));
    process.exit(1);
  }
}

/* ------------------------------------------------------ 方式 A：本机回跳授权 */
async function loopbackFlow(clientId, clientSecret) {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());

  let server = null, port = null, redirectUri = null;
  for (const p of PORTS) {
    server = http.createServer();
    const got = await new Promise((res) => {
      server.once('error', () => res(false));
      server.listen(p, '127.0.0.1', () => res(true));
    });
    if (got) { port = p; break; }
    server = null;
  }
  if (!server) throw new Error('本机 8770-8773 端口都被占用，改用 --device 设备码方式');
  redirectUri = `http://127.0.0.1:${port}`;

  const url = AUTH_URL + '?' + new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    code_challenge: challenge,
    code_challenge_method: 'S256'
  });

  const codeP = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待授权超时（15 分钟）')), 15 * 60 * 1000);
    server.on('request', (req, res) => {
      const u = new URL(req.url, redirectUri);
      if (u.pathname !== '/') { res.writeHead(404).end(); return; }
      const err = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        `<!doctype html><meta charset=utf-8><title>Colab 接入</title>` +
        `<body style="font:16px/1.6 system-ui;padding:56px;max-width:560px;margin:auto">` +
        `<h2 style="color:${err ? '#c00' : '#0a0'}">${err ? '授权失败：' + err : '授权成功'}</h2>` +
        `<p>${err ? '回到终端看错误原因。' : '可以关闭这个页面，回到终端等验证结果。'}</p></body>`
      );
      clearTimeout(timer);
      server.close();
      if (err) reject(new Error('用户拒绝或 Google 返回错误：' + err));
      else if (!code) reject(new Error('回跳里没有 code'));
      else resolve(code);
    });
  });

  say('\n' + C.b('在浏览器打开下面这个链接并授权（选你的 Google 账号）：') + '\n');
  say('  ' + C.y(url) + '\n');
  say(C.dim('  若浏览器和本机不是同一台机器，请改用 --device 设备码方式。'));

  const code = await codeP;
  say(C.dim('\n回跳已收到，正在换 refresh_token…'));
  return exchange({
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier
  });
}

/* --------------------------------------------------- 方式 B：设备码（无回跳） */
async function deviceFlow(clientId, clientSecret) {
  const r = await net.json(DEVICE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: clientId, scope: SCOPE }).toString(),
    timeout: 25000
  });
  const d = r.data || {};
  if (r.status !== 200 || !d.device_code) {
    throw new Error('设备码申请失败：' + (d.error_description || d.error || `HTTP ${r.status}`) +
      '（OAuth 客户端类型需为「电视和受限输入设备」才支持设备码）');
  }
  say('\n' + C.b('在任意设备上打开：') + ' ' + C.y(d.verification_url || 'https://www.google.com/device'));
  say(C.b('输入代码：') + ' ' + C.y(d.user_code) + '\n');
  say(C.dim('  等待授权中（自动轮询）…'));

  const interval = Math.max(5, d.interval || 5) * 1000;
  const deadline = Date.now() + Math.min(d.expires_in || 900, 900) * 1000;
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, interval));
    const t = await net.json(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: d.device_code,
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {})
      }).toString(),
      timeout: 25000
    });
    const j = t.data || {};
    if (j.access_token) return j;
    if (j.error === 'authorization_pending' || j.error === 'slow_down') continue;
    throw new Error('设备码轮询失败：' + (j.error_description || j.error));
  }
  throw new Error('设备码授权超时');
}

/* ------------------------------------------------------------------- 主流程 */
async function main() {
  say(C.b('\nGoogle Colab 接入（官方 colaboratory API）'));

  if (flag('--check')) return checkOnly();

  const netOk = await preflight();
  if (!netOk) {
    say('\n' + C.bad('本机到 Google 不通，先换节点再跑。') +
      C.dim('\n  判定依据：上面三条任一「不通」就说明代理没把 Google 流量送出去，'));
    say(C.dim('  换到能访问 Google 的节点后重跑本脚本即可。'));
    process.exit(2);
  }

  let clientId = opt('--client-id') || process.env.COLAB_CLIENT_ID || '';
  let clientSecret = opt('--client-secret') || process.env.COLAB_CLIENT_SECRET || '';
  const refreshToken = opt('--refresh') || process.env.COLAB_REFRESH_TOKEN || '';

  if (!clientId) {
    say(C.dim('\n没有 client_id。请在 console.cloud.google.com 建「桌面应用」OAuth 客户端。'));
    clientId = await ask('client_id: ');
  }
  if (!clientSecret) clientSecret = await ask('client_secret（可留空）: ');
  if (!clientId) { say(C.bad('client_id 不能为空')); process.exit(1); }

  let tok = null;
  if (refreshToken) {
    say(C.dim('\n用你给的 refresh_token 直接验证…'));
    tok = await exchange({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken
    });
    // refresh_token 可能被 Google 轮换，优先用返回的新值
    tok.refresh_token = tok.refresh_token || refreshToken;
  } else if (flag('--device')) {
    tok = await deviceFlow(clientId, clientSecret);
  } else {
    tok = await loopbackFlow(clientId, clientSecret);
  }

  if (!tok.refresh_token) {
    say('\n' + C.bad('没拿到 refresh_token。') +
      C.dim('\n  常见原因：之前已授权过且没带 prompt=consent（本脚本已自动带上）；'));
    say(C.dim('  或该客户端类型不支持 offline。到 myaccount.google.com/permissions 撤销授权后重跑。'));
    process.exit(1);
  }

  saveCreds({ client_id: clientId, client_secret: clientSecret, refresh_token: tok.refresh_token, scope: SCOPE, saved_at: new Date().toISOString() });
  await verify(tok.access_token);

  say('\n' + C.ok('✓ 接入完成') + C.dim('  之后 lib/colab.js 每次采集都会自动用 refresh_token 续期。'));
  say(C.dim('  验证：curl http://127.0.0.1:7788/api/colab/overview?force=1'));
  say(C.dim('  或重跑：node scripts/colab-auth.mjs --check'));
}

main().catch((e) => {
  say('\n' + C.bad('✗ ' + (e.message || e)));
  if (/fetch failed|timed out|ETIMEDOUT|EAI_AGAIN/i.test(String(e.message || e))) {
    say(C.dim('  网络层失败 —— 代理没把 Google 送出去，换节点再试。'));
  }
  process.exit(1);
});
