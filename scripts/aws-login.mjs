#!/usr/bin/env node
/**
 * AWS 控制台登录（cross-device 流程）辅助脚本
 *
 * 背景：aws CLI 2.37 的 `aws login` 用的是「控制台凭证」，缓存文件一旦损坏/过期，
 * 所有 aws 命令都会直接退出（早期版本连原因都打不出来，只吐一串 hex 文件名）。
 *
 * 本脚本做的事：
 *   1. 起 `aws login --remote`，把授权 URL 落到临时文件，方便外部（浏览器/人）取用
 *   2. 轮询 code 文件 + Windows 剪贴板，一旦拿到授权码，就喂进子进程 stdin
 *   3. 登录成功后自动跑一次 sts get-caller-identity 验证
 *
 * 用法：
 *   node scripts/aws-login.mjs                 # 默认 profile=default，自动读剪贴板
 *   node scripts/aws-login.mjs --profile agent-toolkit
 *   node scripts/aws-login.mjs --no-clipboard  # 只认 code 文件
 *   （另开一个终端）echo '授权码' > <codeFile>  # codeFile 路径脚本会打印出来
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const profile = (() => {
  const i = args.indexOf('--profile');
  return i >= 0 ? args[i + 1] : 'default';
})();
const useClipboard = !args.includes('--no-clipboard');

const codeFile = path.join(os.tmpdir(), `aws-login-code-${profile}.txt`);
const urlFile = path.join(os.tmpdir(), `aws-login-url-${profile}.txt`);
for (const f of [codeFile, urlFile]) { try { fs.unlinkSync(f); } catch (_) {} }

const C = {
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  hi: (s) => `\x1b[36m${s}\x1b[0m`
};
const say = (s = '') => process.stdout.write(s + '\n');

say(C.dim('— AWS 控制台登录 —'));
say(`  profile: ${C.hi(profile)}`);
say(`  授权码写入: ${C.hi(codeFile)}`);
say('');

const child = spawn('aws', ['login', '--remote', '--profile', profile], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true
});

let buf = '';
let urlShown = false;
let fed = false;

child.stdout.on('data', (d) => {
  buf += d.toString();
  // 抓 URL
  if (!urlShown) {
    const m = buf.match(/https:\/\/[^\s]+authorize[^\s]*/);
    if (m) {
      urlShown = true;
      fs.writeFileSync(urlFile, m[0] + '\n');
      say(C.ok('授权链接（浏览器打开，登录后复制页面上显示的授权码）:'));
      say(C.hi(m[0]));
      say('');
      say(C.dim(`链接也写在 ${urlFile}`));
      say(C.dim(useClipboard
        ? '页面上点「复制」授权码即可，脚本会自动从剪贴板抓取并提交（也可写入上面的文件）。'
        : '拿到授权码后，把它写进上面的「授权码写入」文件即可，脚本会自动继续。'));
    }
  }
});

child.stderr.on('data', (d) => {
  const s = d.toString().trim();
  if (s) say(C.bad(s));
});

// ── 剪贴板辅助：页面上「复制」一下就能自动提交，不用手工写文件 ──
// 注意：AWS 的验证码很长，复制后剪贴板里带换行，必须先把换行去掉
function readClipboard() {
  if (!useClipboard || process.platform !== 'win32') return '';
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'],
    { encoding: 'utf8', windowsHide: true, timeout: 4000 });
  return (r.stdout || '').replace(/[\r\n]+/g, '').trim();
}

// 授权码形态：去掉换行后无任何空白、较长、只含 base64/url-safe 字符
function looksLikeCode(s) {
  return !!s && s.length >= 30 && s.length <= 4000 && !/\s/.test(s) && /^[A-Za-z0-9+/=_.\-]+$/.test(s);
}

const clipAtStart = readClipboard(); // 起始值不计入，避免误喂旧内容
let codeSeen = '';

// 轮询授权码文件 + 剪贴板
const timer = setInterval(() => {
  if (fed) return;

  let raw = '';
  if (fs.existsSync(codeFile)) {
    raw = fs.readFileSync(codeFile, 'utf8').replace(/[\r\n]+/g, '').trim();
    if (raw) { try { fs.unlinkSync(codeFile); } catch (_) {} }
  }
  if (!raw) {
    const clip = readClipboard();
    if (clip && clip !== clipAtStart && clip !== codeSeen && looksLikeCode(clip)) {
      codeSeen = clip;
      raw = clip;
    }
  }
  if (!raw) return;

  // 防重入：文件与剪贴板可能是同一个码
  if (codeSeen && raw !== codeSeen) codeSeen = raw;
  fed = true;
  say('');
  say(C.dim(`收到授权码（${raw.length} 字符），提交中…`));
  child.stdin.write(raw + '\n');
  codeSeen = raw;
}, 800);

child.on('close', (code) => {
  clearInterval(timer);
  say('');
  if (code !== 0) {
    say(C.bad(`aws login 退出码 ${code}（未完成登录）`));
    process.exit(1);
  }
  say(C.ok('登录成功，验证凭据…'));
  const r = spawnSync('aws', ['sts', 'get-caller-identity', '--output', 'json',
    '--no-cli-pager', '--profile', profile], { encoding: 'utf8', windowsHide: true });
  const out = (r.stdout || '').trim();
  if (out) {
    try {
      const j = JSON.parse(out);
      say(`  ${C.ok('✓')} account ${j.Account}  arn ${j.Arn}`);
    } catch (_) { say('  ' + out); }
  } else {
    say(C.bad('验证失败: ' + (r.stderr || '').trim()));
    process.exit(1);
  }
});

// 兜底：15 分钟没拿到码就退出，别留僵尸进程
setTimeout(() => {
  if (!fed) {
    say('');
    say(C.bad('等待授权码超时（15 分钟），已退出。重跑本脚本再试。'));
    try { child.kill(); } catch (_) {}
    process.exit(2);
  }
}, 15 * 60 * 1000).unref?.();
