'use strict';
/* 真实采集：通过本机 OpenSSH 以只读方式读取远端 /proc，不安装任何 agent。
   用 `ssh <alias> sh -s` + stdin 喂脚本，避免 Windows → POSIX 的引号地狱。 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const SCRIPT = [
  'echo "host=$(hostname 2>/dev/null)"',
  'echo "os=$(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-unknown}")"',
  'echo "cpus=$(nproc 2>/dev/null || grep -c "^processor" /proc/cpuinfo 2>/dev/null)"',
  'awk \'/^cpu /{t=0; for(i=2;i<=9;i++) t+=$i; print "cpu1_total=" t; print "cpu1_idle=" ($5+$6)}\' /proc/stat',
  'awk \'{print "t1="$1}\' /proc/uptime',
  'sleep 0.5',
  'awk \'/^cpu /{t=0; for(i=2;i<=9;i++) t+=$i; print "cpu2_total=" t; print "cpu2_idle=" ($5+$6)}\' /proc/stat',
  'awk \'{print "t2="$1}\' /proc/uptime',
  'awk \'/^usage_usec/{print "cg_usage2="$2}\' /sys/fs/cgroup/cpu.stat 2>/dev/null',
  'awk \'/^MemTotal:/{print "mem_total="$2} /^MemAvailable:/{print "mem_avail="$2} /^MemFree:/{print "mem_free="$2}\' /proc/meminfo',
  /* cgroup v2：容器自身口径（沙箱共享宿主机，/proc/stat 读到的是整台宿主机的 CPU） */
  'echo "cg=$(test -f /sys/fs/cgroup/cpu.stat && echo 1 || echo 0)"',
  'awk \'{print "cpu_max="$1" "$2}\' /sys/fs/cgroup/cpu.max 2>/dev/null',
  'awk \'/^usage_usec/{print "cg_usage1="$2}\' /sys/fs/cgroup/cpu.stat 2>/dev/null',
  'echo "cg_mem_cur=$(cat /sys/fs/cgroup/memory.current 2>/dev/null)"',
  'echo "cg_mem_max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null)"',
  'df -Pk / 2>/dev/null | awk \'NR==2{print "disk_total="$2; print "disk_used="$3}\'',
  'awk \'{print "uptime="$1}\' /proc/uptime',
  'awk \'{print "load1="$1}\' /proc/loadavg',
  'awk -F"[: ]+" \'/:/{if($2!="lo"){rx+=$3; tx+=$11}} END{print "net_rx=" rx+0; print "net_tx=" tx+0}\' /proc/net/dev',
  'ps -eo pcpu=,pmem=,comm= 2>/dev/null | sort -k1 -rn | head -5 | awk \'{printf "proc=%s|%s|%s\\n",$1,$2,$3}\''
].join('\n');

function sshAliasConfigured(alias) {
  const cfg = path.join(os.homedir(), '.ssh', 'config');
  if (!fs.existsSync(cfg)) return false;
  const text = fs.readFileSync(cfg, 'utf8');
  return new RegExp(`^\\s*Host\\s+.*\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'm').test(text);
}

function parse(stdout) {
  const kv = {};
  const procs = [];
  for (const line of stdout.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k === 'proc') {
      const [cpu, mem, name] = v.split('|');
      procs.push({ name, cpu: +cpu || 0, mem: +mem || 0 });
    } else kv[k] = v;
  }
  const n = (k) => (kv[k] === undefined ? undefined : Number(kv[k]));

  let cpu;
  if (n('cpu2_total') && n('cpu1_total')) {
    const dt = n('cpu2_total') - n('cpu1_total');
    const di = n('cpu2_idle') - n('cpu1_idle');
    if (dt > 0) cpu = Math.max(0, Math.min(100, (1 - di / dt) * 100));
  }

  /* 容器口径：有 cgroup v2 就优先用它，否则 /proc 读到的是整台宿主机 */
  let scope = 'host';
  const u1 = n('cg_usage1'), u2 = n('cg_usage2'), dtSec = n('t2') - n('t1');
  const quotaRaw = (kv.cpu_max || '').split(/\s+/);
  const quota = Number(quotaRaw[0]);
  const period = Number(quotaRaw[1]) || 100000;
  // 只有拿到有限配额才算「容器口径」；microVM / 独占机上 /proc 就是本机，保持 host
  const containerized = kv.cg === '1' && quota > 0 && Number.isFinite(quota);
  if (containerized && u1 !== undefined && u2 !== undefined && dtSec > 0) {
    const cores = (u2 - u1) / 1e6 / dtSec;               // 这段时间实际吃掉的核数
    const limit = quota / period;
    if (limit > 0) {
      cpu = Math.max(0, Math.min(100, (cores / limit) * 100));
      scope = 'container';
      kv.cpu_limit = limit.toFixed(2);
    }
  }

  const memTotal = n('mem_total');
  const memAvail = n('mem_avail') ?? n('mem_free');
  let mem = memTotal && memAvail !== undefined ? (1 - memAvail / memTotal) * 100 : undefined;
  const cgCur = n('cg_mem_cur'), cgMax = n('cg_mem_max');
  if (scope === 'container' && cgCur !== undefined && cgMax && Number.isFinite(cgMax)) {
    mem = Math.max(0, Math.min(100, (cgCur / cgMax) * 100));
  }
  const diskTotal = n('disk_total');
  const diskUsed = n('disk_used');
  const disk = diskTotal ? (diskUsed / diskTotal) * 100 : undefined;

  return {
    hostname: kv.host,
    os: kv.os,
    cpus: n('cpus'),
    cpu,
    mem,
    disk,
    memUsedGB: scope === 'container' && cgCur ? +(cgCur / 1073741824).toFixed(1)
      : (memTotal && memAvail !== undefined ? +((memTotal - memAvail) / 1048576).toFixed(1) : undefined),
    memTotalGB: scope === 'container' && cgMax && Number.isFinite(cgMax) ? +(cgMax / 1073741824).toFixed(1)
      : (memTotal ? +(memTotal / 1048576).toFixed(1) : undefined),
    diskTotalGB: diskTotal ? +(diskTotal / 1048576).toFixed(1) : undefined,
    diskUsedGB: diskUsed ? +(diskUsed / 1048576).toFixed(1) : undefined,
    uptime: n('uptime'),
    load: n('load1'),
    scope,
    cpuLimit: n('cpu_limit'),
    netRxBytes: n('net_rx'),
    netTxBytes: n('net_tx'),
    procs
  };
}

/**
 * @param {object} host  主机记录
 * @param {object} [opts] 显式直连参数（用于 AWS 主机在凭据失效时走 SSH 旁路）
 *        opts.target = { host, user, key, port }
 * @returns {Promise<object>} 采集结果
 */
function probeHost(host, opts = {}) {
  const t = opts.target || null;
  const alias = host.sshAlias || host.name;
  const started = Date.now();
  return new Promise((resolve) => {
    if (!t && host.mode !== 'ssh') {
      return resolve({ ok: false, error: '该主机未启用 SSH 采集模式', at: new Date().toISOString() });
    }
    if (!t && !sshAliasConfigured(alias)) {
      return resolve({ ok: false, error: `~/.ssh/config 中找不到别名 "${alias}"`, at: new Date().toISOString(), durationMs: 0 });
    }
    let out = '', err = '', done = false;
    // 直连模式：显式给出 host/user/key/port，不依赖 ~/.ssh/config
    const targetArgs = t
      ? [
          ...(t.port ? ['-p', String(t.port)] : []),
          ...(t.user ? ['-l', t.user] : []),
          ...(t.key ? ['-i', t.key] : []),
          t.host
        ]
      : [alias];
    const child = spawn('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ServerAliveInterval=5',
      '-o', 'ServerAliveCountMax=2',
      ...targetArgs, 'sh -s'
    ], { windowsHide: true });

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve({ ok: false, error: '连接超时（>15s），主机可能已回收或网络不通', at: new Date().toISOString(), durationMs: Date.now() - started });
    }, 15000);

    child.on('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ ok: false, error: 'ssh 启动失败：' + e.message, at: new Date().toISOString(), durationMs: Date.now() - started });
    });
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (code !== 0 || !out.trim()) {
        const msg = (err || '').trim().split(/\r?\n/).filter(Boolean).pop() || `ssh 退出码 ${code}`;
        return resolve({ ok: false, error: msg, at: new Date().toISOString(), durationMs });
      }
      const parsed = parse(out);
      resolve({ ok: true, ...parsed, at: new Date().toISOString(), durationMs });
    });

    child.stdin.write(SCRIPT + '\n');
    child.stdin.end();
  });
}

module.exports = { probeHost, sshAliasConfigured, SCRIPT, parse };
