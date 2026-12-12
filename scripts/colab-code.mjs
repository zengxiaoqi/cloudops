/**
 * 诊断用：只做「起本地回跳 + 抓 code」，不做换取。
 * 换取交给调用方用 curl 手工执行，便于看到 Google 返回的原始响应。
 *
 * 用法：node scripts/colab-code.mjs --client-id ID [--out /tmp/colab-code.json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const getArg = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : null;
};

const clientId = getArg('--client-id');
const outPath = getArg('--out') || path.join(os.tmpdir(), 'colab-code.json');
if (!clientId) { console.error('缺少 --client-id'); process.exit(1); }

const SCOPE = 'https://www.googleapis.com/auth/colaboratory.readonly';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const verifier = b64url(crypto.randomBytes(32));
const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());

let server = null, port = null;
for (const p of [8770, 8771, 8772, 8773]) {
  server = http.createServer();
  const ok = await new Promise((res) => {
    server.once('error', () => res(false));
    server.listen(p, '127.0.0.1', () => res(true));
  });
  if (ok) { port = p; break; }
  server = null;
}
if (!server) { console.error('8770-8773 端口全占用了'); process.exit(1); }

const redirectUri = `http://127.0.0.1:${port}`;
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

console.log('AUTH_URL=' + url);
console.log('WAITING on ' + redirectUri);

server.on('request', (req, res) => {
  const u = new URL(req.url, redirectUri);
  const err = u.searchParams.get('error');
  const code = u.searchParams.get('code');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
    `<meta charset=utf-8><body style="font:16px/1.6 system-ui;padding:48px">` +
    `<h2 style="color:${err ? '#c00' : '#0a0'}">${err ? '授权失败：' + err : '授权成功，可以关闭本页'}</h2></body>`
  );
  if (!err && code) {
    fs.writeFileSync(outPath, JSON.stringify({ code, verifier, redirect_uri: redirectUri, at: Date.now() }, null, 2));
    console.log('CODE_SAVED=' + outPath);
  } else {
    console.log('ERROR=' + (err || 'no code'));
  }
  server.close();
  setTimeout(() => process.exit(0), 300);
});
