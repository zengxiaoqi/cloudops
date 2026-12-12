#!/usr/bin/env node
/**
 * reset-store.mjs —— 安全重置 CloudDeck 数据（data/store.json → 初始演示数据）
 *
 * 为什么需要脚本：界面上「重置」按钮已移除，POST /api/reset 默认返回 403
 * （误点一次就会抹掉全部真实主机与账单）。这个脚本把整套流程收敛成一条命令，
 * 并且强制：先看摘要 → 手打确认词 → 自动备份 → 停服校验 → 原子写盘。
 *
 * 用法：
 *   node scripts/reset-store.mjs              # 交互式，需要手打 reset 确认
 *   node scripts/reset-store.mjs --dry-run    # 只看计划，不动任何文件
 *   node scripts/reset-store.mjs --yes        # 跳过确认（给 CI / 你自己用；仍会备份）
 *   node scripts/reset-store.mjs --stop       # 检测到服务在跑时，自动停掉再重置
 *   node scripts/reset-store.mjs --port 7799  # 自定义端口（默认 7788 / 环境变量 PORT）
 *
 * 退出码：0 成功 · 1 出错 · 2 未确认 · 3 服务在跑且没给 --stop · 4 备份失败
 *
 * 回滚：把 data/store.json.bak.<时间戳> 复制回 data/store.json，再启动服务即可。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildStore } = require('../lib/seed.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const STORE = path.join(DATA_DIR, 'store.json');
const CONFIRM_WORD = 'reset';

/* ---------------- 终端样式 ---------------- */
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = paint('2'), bold = paint('1'), red = paint('31');
const green = paint('32'), yellow = paint('33'), cyan = paint('36');
const say = (s = '') => process.stdout.write(s + '\n');

/* ---------------- 参数 ---------------- */
const argv = process.argv.slice(2);
const has = (...names) => names.some((n) => argv.includes(n));
const valOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

if (has('-h', '--help')) {
  say(`
${bold('安全重置 CloudDeck 数据')}

  node scripts/reset-store.mjs [选项]

  --dry-run, -n   只打印计划与影响范围，不修改任何文件
  --yes, -y       跳过确认词（仍会自动备份）
  --stop          检测到服务在跑时，先把它停掉（Windows 用 taskkill /F）
  --port <n>      服务端口，默认 ${process.env.PORT || 7788}
  --help, -h      显示本帮助

  退出码：0 成功 · 1 出错 · 2 未确认 · 3 服务在跑但没给 --stop · 4 备份失败
`);
  process.exit(0);
}

const DRY = has('--dry-run', '-n');
const YES = has('--yes', '-y');
const STOP = has('--stop');
const PORT = Number(valOf('--port', process.env.PORT || 7788)) || 7788;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 数据摘要 ---------------- */
function readStore() {
  if (!fs.existsSync(STORE)) return null;
  try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch (e) {
    return { __broken: e.message };
  }
}

function summarize(data) {
  if (!data) return { exists: false };
  if (data.__broken) return { exists: true, broken: data.__broken };
  const hosts = Array.isArray(data.hosts) ? data.hosts : [];
  const billing = Array.isArray(data.billing) ? data.billing : [];
  const byProvider = {};
  for (const h of hosts) byProvider[h.providerId] = (byProvider[h.providerId] || 0) + 1;
  const cur = new Date().toISOString().slice(0, 7);
  let real = 0, mock = 0;
  for (const e of billing) {
    if ((e.date || '').slice(0, 7) !== cur) continue;
    if (e.mock) mock += Number(e.amount) || 0; else real += Number(e.amount) || 0;
  }
  return {
    exists: true,
    hosts: hosts.length,
    billing: billing.length,
    byProvider,
    realSpend: +real.toFixed(2),
    mockSpend: +mock.toFixed(2),
    bytes: fs.statSync(STORE).size
  };
}

/* ---------------- 端口探测与停服 ---------------- */
function isServiceUp(port, timeout = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function findListenerPid(port) {
  if (process.platform === 'win32') {
    const r = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0 || !r.stdout) return null;
    for (const line of r.stdout.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const f = line.trim().split(/\s+/);
      // TCP 127.0.0.1:7788 0.0.0.0:0 LISTENING 12345
      if (f[1] && f[1].endsWith(':' + port)) {
        const pid = Number(f[f.length - 1]);
        if (Number.isFinite(pid) && pid > 0) return pid;
      }
    }
    return null;
  }
  const r = spawnSync('lsof', ['-ti:' + String(port)], { encoding: 'utf8' });
  const pid = parseInt(String(r.stdout || '').trim().split(/\s+/)[0], 10);
  return Number.isFinite(pid) ? pid : null;
}

async function stopService(port) {
  const pid = findListenerPid(port);
  if (!pid) return { ok: false, reason: '找不到监听该端口的进程（可能权限不足或已退出）' };
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/F'], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0 && !/not found|没有找到/i.test(r.stderr || '')) {
      return { ok: false, reason: `taskkill 失败：${(r.stderr || '').trim() || r.status}`, pid };
    }
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch (e) { return { ok: false, reason: e.message, pid }; }
  }
  for (let i = 0; i < 24; i++) {
    if (!(await isServiceUp(port, 200))) return { ok: true, pid };
    await sleep(250);
  }
  return { ok: false, reason: `进程 ${pid} 在 6 秒内没有释放端口`, pid };
}

/* ---------------- 备份与写盘 ---------------- */
function backup() {
  if (!fs.existsSync(STORE)) return null;
  const ts = new Date().toISOString().replace(/[:]/g, '').replace('T', '-').slice(0, 15);
  const dst = `${STORE}.bak.${ts}`;
  fs.copyFileSync(STORE, dst);
  const size = fs.statSync(dst).size;
  if (!size) throw new Error(`备份文件为空：${dst}`);
  return { path: dst, size };
}

function writeSeed() {
  const next = buildStore();
  const tmp = STORE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, STORE); // 原子替换：不会留下半个文件
  return next;
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => { rl.close(); resolve(answer); });
  });
}

/* ---------------- 主流程 ---------------- */
async function main() {
  say('');
  say(bold('CloudDeck 数据重置') + dim(`  →  ${STORE}`));
  say(dim('─'.repeat(64)));

  const cur = summarize(readStore());
  if (!cur.exists) {
    say(yellow('数据文件不存在。') + ' 服务下次启动时会自动按 seed 生成一份，无需重置。');
    return 0;
  }
  if (cur.broken) {
    say(red('数据文件无法解析：') + cur.broken);
    say('仍然可以重置（会先把这个坏文件原样备份）。');
  } else {
    say(`当前：${bold(String(cur.hosts))} 台主机 · ${bold(String(cur.billing))} 条账单 · ${(cur.bytes / 1024).toFixed(0)} KB`);
    const dist = Object.entries(cur.byProvider).map(([k, v]) => `${k}×${v}`).join(' · ');
    if (dist) say(dim(`  服务商分布：${dist}`));
    say(`  本月真实支出 ${green('$' + cur.realSpend.toFixed(2))}` +
        (cur.mockSpend ? dim(`（另有模拟主机演示金额 $${cur.mockSpend.toFixed(2)}）`) : ''));
  }

  say('');
  say(red('重置后：以上全部主机、账单、预算、发票都会被替换为初始演示数据，无法在界面上撤销。'));
  say(dim(`唯一保障：动手前自动备份到 data/store.json.bak.<时间戳>`));
  say('');

  const up = await isServiceUp(PORT);
  say(`服务状态：${up ? yellow(`运行中（127.0.0.1:${PORT}）`) : dim('未运行')}`);
  if (up) {
    if (!STOP) {
      say('');
      say(red('服务正在运行，此时直接改文件没有意义') + dim(' —— 进程内存里的旧数据会在下一次采集时覆盖回来。'));
      say(`请先停服，或加上 ${cyan('--stop')} 让脚本代劳：`);
      say(dim(`  node scripts/reset-store.mjs --stop`));
      say('');
      return 3;
    }
    say(dim('（--stop 已指定，稍后会先停服）'));
  }
  say('');

  if (DRY) {
    say(green('干跑模式：') + '以下是要执行的动作，未做任何修改。');
    say(dim('  1. 停服（如未运行则跳过）'));
    say(dim('  2. 备份 store.json → data/store.json.bak.<ts>'));
    say(dim('  3. 用 lib/seed.js 的 buildStore() 原子写入新文件'));
    say(dim('  4. 提示你重新启动服务'));
    say('');
    return 0;
  }

  if (!YES) {
    if (!process.stdin.isTTY) {
      say(red('非交互环境（stdin 不是终端），为避免被误调用，拒绝执行。'));
      say(dim('确认要重置请显式加 --yes。'));
      return 2;
    }
    const ans = (await ask(`确认请手打 ${bold(CONFIRM_WORD)}（其他任意输入即取消）：`)).trim().toLowerCase();
    if (ans !== CONFIRM_WORD) {
      say('');
      say(yellow('已取消，没有修改任何文件。'));
      return 2;
    }
  }

  say('');
  if (up) {
    const r = await stopService(PORT);
    if (!r.ok) {
      say(red('停服失败：') + r.reason);
      say(dim('请手动停掉服务后重跑本脚本（数据未改动）。'));
      return 1;
    }
    say(green('✓ ') + `已停止服务（PID ${r.pid}）`);
  }

  let bak;
  try {
    bak = backup();
  } catch (e) {
    say(red('备份失败，已中止（数据未改动）：') + e.message);
    return 4;
  }
  say(bak ? green('✓ ') + `已备份 ${path.basename(bak.path)}（${(bak.size / 1024).toFixed(0)} KB）` : dim('· 原文件不存在，跳过备份'));

  try {
    const next = writeSeed();
    say(green('✓ ') + `已写入演示数据：${next.hosts.length} 台主机 · ${next.billing.length} 条账单`);
  } catch (e) {
    say(red('写入失败：') + e.message);
    if (bak) say(dim(`原数据还在 ${bak.path}，复制回去即可回滚。`));
    return 1;
  }

  say('');
  say(bold('完成。') + ` 重新启动：${cyan('node server.js')}${process.platform === 'win32' ? dim('（或双击 start-clouddeck.bat）') : ''}`);
  if (bak) say(dim(`若不满意，回滚（在项目根目录执行）：cp "data/${path.basename(bak.path)}" "data/store.json"  —— 注意目录里可能有多份备份，请指定具体某一份`));
  say('');
  return 0;
}

main()
  .then((code) => process.exit(code || 0))
  .catch((e) => {
    console.error(red('意外错误：') + (e && e.stack ? e.stack : e));
    process.exit(1);
  });
