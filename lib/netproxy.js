/**
 * 带代理的 HTTP 客户端（零 npm 依赖，底层复用系统 curl）
 *
 * 为什么不用 Node 自带的 fetch：
 *   Node 22 的 fetch 既不走系统代理、也不认 env 代理（EnvHttpProxyAgent 本机实测只会超时）。
 *   而本机浏览器能正常打开 Google → 说明代理本身没问题，是 Node 不会用它。
 *   手写 CONNECT+TLS 在这条 v2rayN 隧道上会出 TLS record 错（实测多次），所以走 curl ——
 *   curl 是 Windows 10+ 自带组件，已验证能经 127.0.0.1:10808 访问 Google。
 *
 * 代理自动发现：显式 env → 常见本地端口（10808/10809/7890/1080/8080）→ env 代理。
 * 选中结果按进程缓存 10 分钟。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const PICK_TTL_MS = 10 * 60 * 1000;
let picked = { at: 0, proxy: undefined, url: '', reach: '' };

function candidates() {
  const list = [];
  const push = (host, port) => {
    if (!host || !port) return;
    const h = String(host).replace(/^\[|\]$/g, '');
    if (!list.some((c) => c.host === h && c.port === Number(port))) list.push({ host: h, port: Number(port) });
  };
  const explicit = process.env.CLOUDOPS_PROXY || process.env.CLOUDOPS_HTTP_PROXY;
  if (explicit) {
    try { const u = new URL(explicit.includes('://') ? explicit : 'http://' + explicit); push(u.hostname, u.port || 8080); } catch (_) {}
  }
  ['10808', '10809', '7890', '1080', '8080'].forEach((p) => push('127.0.0.1', p));
  for (const k of ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY']) {
    const v = process.env[k];
    if (!v) continue;
    try { const u = new URL(v.includes('://') ? v : 'http://' + v); push(u.hostname, u.port || 8080); } catch (_) {}
  }
  return list;
}

function curlBin() {
  if (process.env.CLOUDOPS_CURL) return process.env.CLOUDOPS_CURL;
  if (process.platform === 'win32') return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
  return 'curl';
}

/** 跑一次 curl，返回 {status, headers, text, exitCode, stderr}
 *  用 -o/-D 落盘而不是 -i：走代理时 curl 会把 "HTTP/1.1 200 Connection established"
 *  也混进输出，靠字符串切头很容易切错，读写临时文件最稳。
 */
function runCurl(urlStr, opt = {}) {
  return new Promise((resolve) => {
    const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const bodyPath = path.join(os.tmpdir(), `cloudops-body-${tag}.tmp`);
    const headPath = path.join(os.tmpdir(), `cloudops-head-${tag}.tmp`);
    const clean = () => { for (const f of [bodyPath, headPath, cfgPath]) { try { fs.unlinkSync(f); } catch (_) {} } };
    let cfgPath = null;

    const args = [
      '-sS', '--http1.1', '--noproxy', '',
      '--max-time', String(Math.ceil((opt.timeout || 25000) / 1000)),
      '-X', opt.method || 'GET',
      '-o', bodyPath, '-D', headPath,
      '-w', '%{http_code}'
    ];
    // 有 body 时必须走 --data-binary @-（curl 才会补 Content-Length；只写 -X POST 会 411）
    if (opt.body !== undefined && opt.body !== null) args.push('--data-binary', '@-');
    if (opt.proxy) args.push('-x', `http://${opt.proxy.host}:${opt.proxy.port}`);

    const headers = Object.assign({ 'User-Agent': 'cloudops/1.0' }, opt.headers || {});
    if (Object.keys(headers).length) {
      cfgPath = path.join(os.tmpdir(), `cloudops-curl-${tag}.cfg`);
      fs.writeFileSync(cfgPath, Object.entries(headers)
        .map(([k, v]) => `header = "${String(k)}: ${String(v).replace(/"/g, '\\"')}"`).join('\n') + '\n', { mode: 0o600 });
      args.push('-K', cfgPath);
    }
    args.push('--url', urlStr);

    const child = execFile(curlBin(), args, {
      timeout: (opt.timeout || 25000) + 5000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8'
    }, (err, stdout, stderr) => {
      // curl 退出后文件偶尔还没刷完（实测过 200 但 body 读到空的情况），最多重试 3 次共 ~150ms
      const readStable = (f) => {
        let v = '';
        for (let i = 0; i < 4; i++) {
          try { v = fs.readFileSync(f, 'utf8'); } catch (_) { v = ''; }
          if (v) return v;
          if (i < 3) { const t = Date.now(); while (Date.now() - t < 50) { /* 短暂自旋，避免异步 */ } }
        }
        return v;
      };
      let text = readStable(bodyPath);
      let headText = readStable(headPath);
      clean();

      // 头部文件可能有多段（CONNECT 那段 + 真正的响应），取最后一段
      const blocks = headText.split(/\r?\n\r?\n/).filter((b) => /^HTTP\/1\.[01]\s+\d{3}/.test(b));
      const last = blocks.length ? blocks[blocks.length - 1] : '';
      const lines = last.split(/\r?\n/);
      const hdrs = {};
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) hdrs[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
      }
      const codeFromW = Number((String(stdout || '').trim().split(/\s+/).pop()) || 0);
      const codeFromHead = Number((lines[0] || '').split(/\s+/)[1] || 0);

      resolve({
        status: codeFromW || codeFromHead,
        headers: hdrs,
        text,
        exitCode: err ? (err.code ?? 1) : 0,
        stderr: String(stderr || '')
      });
    });
    if (opt.body !== undefined && opt.body !== null) child.stdin.end(String(opt.body));
    else child.stdin.end();
  });
}

/** 探出可用代理并缓存；probeUrl 用于验证「代理真的能到这个目标」 */
async function pickProxy(probeUrl, timeout) {
  if (Date.now() - picked.at < PICK_TTL_MS && picked.proxy !== undefined && picked.url === probeUrl) return picked.proxy;

  for (const c of candidates()) {
    const r = await runCurl(probeUrl, { proxy: c, timeout: Math.min(timeout, 6000), method: 'GET' });
    // 只要拿到任何 HTTP 状态码（含 401/403/404）就说明这条代理能到目标
    if (r.status > 0) {
      picked = { at: Date.now(), proxy: c, url: probeUrl, reach: `HTTP ${r.status}` };
      if (process.env.CLOUDOPS_DEBUG) console.error('[netproxy] 选中代理', c.host + ':' + c.port, '→', probeUrl, `HTTP ${r.status}`);
      return c;
    }
  }
  picked = { at: Date.now(), proxy: null, url: probeUrl, reach: 'direct' };
  return null;
}

/**
 * 发请求（自动选代理，失败自动换代理重试一次）
 * @returns {Promise<{status:number, headers:object, text:string, via:string}>}
 */
async function request(urlStr, opt = {}) {
  const timeout = opt.timeout || 25000;
  let proxy = await pickProxy(new URL(urlStr).origin + '/', timeout);
  let r = await runCurl(urlStr, Object.assign({}, opt, { proxy }));
  if (r.status === 0 || /(52|56|35|7)\b/.test(String(r.exitCode))) {
    // 代理挂了或不可达 → 清缓存重探一次
    picked = { at: 0, proxy: undefined, url: '', reach: '' };
    proxy = await pickProxy(new URL(urlStr).origin + '/', timeout);
    r = await runCurl(urlStr, Object.assign({}, opt, { proxy }));
  }
  if (r.status === 0) {
    const e = new Error('请求失败：' + (r.stderr.trim().split('\n').pop() || `curl exit ${r.exitCode}`));
    e.code = 'NETWORK';
    throw e;
  }
  return { status: r.status, headers: r.headers, text: r.text, via: proxy ? `${proxy.host}:${proxy.port}` : 'direct' };
}

/** 便捷版：带 JSON 解析 */
async function json(urlStr, opt) {
  const r = await request(urlStr, Object.assign({}, opt, {
    headers: Object.assign({ Accept: 'application/json' }, (opt && opt.headers) || {})
  }));
  let data = null;
  try { data = r.text ? JSON.parse(r.text) : {}; } catch (_) { data = null; }
  return { status: r.status, data, text: r.text, via: r.via };
}

function currentProxy() { return picked; }

module.exports = { request, json, candidates, pickProxy, currentProxy, runCurl };
