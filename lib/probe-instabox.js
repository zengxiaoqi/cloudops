'use strict';
/* 真实采集：InstaBox 免费机没有入站 IP，只能走官方 CLI 的 exec 通道。
   复用 probe.js 的只读脚本与解析器，返回结构完全一致。

   多账号：CLI 的配置目录取自 XDG_CONFIG_HOME（默认 ~/.config），
   所以 host.instaboxProfile 非空时，给子进程注入
   XDG_CONFIG_HOME=~/.config/instabox-profiles/<profile>，
   CLI 就会读该目录下的 instabox/credentials.json —— 每个账号一台机器互不干扰。
   默认账号留空即可。本模块不读取、不打印任何凭据。 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SCRIPT, parse } = require('./probe');

/** 找 npx 缓存里的 CLI 入口，避免每次 exec 都跑一遍 npx（省 3-5s） */
function findCli() {
  const explicit = process.env.INSTABOX_CLI;
  if (explicit && fs.existsSync(explicit)) return { cmd: process.execPath, args: [explicit], label: explicit };

  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'npm-cache', '_npx'),
    path.join(os.homedir(), 'AppData', 'Local', 'npm-cache', '_npx'),
    path.join(os.homedir(), '.npm', '_npx')
  ].filter(Boolean);

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root)) {
      const entry = path.join(root, dir, 'node_modules', 'instabox', 'bin', 'instabox.mjs');
      if (fs.existsSync(entry)) return { cmd: process.execPath, args: [entry], label: entry };
    }
  }
  return { cmd: 'npx', args: ['-y', 'instabox@latest'], label: 'npx instabox@latest' };
}

const CLI = findCli();

/** 按 profile 组装子进程环境；profile 为空则沿用默认账号 */
function accountEnv(profile) {
  const name = String(profile || '').trim();
  if (!name) return process.env;
  const base = name.includes('/') || name.includes('\\')
    ? name
    : path.join(os.homedir(), '.config', 'instabox-profiles', name);
  return { ...process.env, XDG_CONFIG_HOME: base };
}

function profileConfigured(profile) {
  const name = String(profile || '').trim();
  if (!name) return true;                       // 默认账号
  const env = accountEnv(name);
  return fs.existsSync(path.join(env.XDG_CONFIG_HOME, 'instabox', 'credentials.json'));
}

function probeInstabox(host) {
  const machine = (host.instaboxName || host.name || '').trim();
  const started = Date.now();
  return new Promise((resolve) => {
    if (!machine) {
      return resolve({ ok: false, error: '未填写 InstaBox 机器名', at: new Date().toISOString(), durationMs: 0 });
    }
    let out = '', err = '', done = false;
    const child = spawn(CLI.cmd, [...CLI.args, 'exec', machine, '--stdin', '--timeout', '120', '--', 'sh', '-s'], {
      windowsHide: true,
      env: accountEnv(host.instaboxProfile)
    });

    // CLI 本身就要 3-7s，另外给远端脚本留 60s
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve({ ok: false, error: '采集超时（>75s），机器可能在冷却或已休眠', at: new Date().toISOString(), durationMs: Date.now() - started });
    }, 75000);

    child.on('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ ok: false, error: 'instabox CLI 启动失败：' + e.message, at: new Date().toISOString(), durationMs: Date.now() - started });
    });
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      const durationMs = Date.now() - started;
      // CLI 的报错多数落在 stdout 上，优先看有没有解析结果
      const parsed = parse(out);
      if (code !== 0 || !parsed.hostname) {
        const msg = ((err + '\n' + out).trim().split(/\r?\n/).filter(Boolean).pop()) || `instabox 退出码 ${code}`;
        return resolve({ ok: false, error: msg.slice(0, 200), at: new Date().toISOString(), durationMs });
      }
      resolve({ ok: true, ...parsed, via: 'instabox-cli', at: new Date().toISOString(), durationMs });
    });

    child.stdin.write(SCRIPT + '\n');
    child.stdin.end();
  });
}

module.exports = { probeInstabox, findCli, CLI, accountEnv, profileConfigured };
