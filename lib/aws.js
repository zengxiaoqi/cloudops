'use strict';
/* AWS 接入：本机已装 AWS CLI v2，所有调用都走它，不引入 SDK、不在面板里存密钥。
   凭据沿用 CLI 自己的机制（aws login 的临时凭据 / SSO / 环境变量 / ~/.aws/credentials），
   本模块只负责解析 JSON 输出。 */

const { execFile } = require('child_process');

const CLI = process.env.AWS_CLI || 'aws';

/** 跑一条 aws 命令，返回解析后的 JSON */
function aws(args, { timeout = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(CLI, [...args, '--output', 'json'], {
      timeout,
      windowsHide: true,
      maxBuffer: 24 * 1024 * 1024,
      env: process.env
    }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return reject(new Error('没有找到 aws 命令，请先安装 AWS CLI v2'));
      const errText = (stderr || '').trim();
      if (err) {
        if (/session has expired|reauthenticate/i.test(errText)) {
          return reject(new Error('AWS 会话已过期，请在本机终端执行 `aws login` 重新登录后再试'));
        }
        if (/Unable to locate credentials|NoCredentialProviders/i.test(errText)) {
          return reject(new Error('没有可用凭据，请先执行 `aws login` 或 `aws configure sso`'));
        }
        return reject(new Error(errText.split('\n').filter(Boolean).pop() || err.message));
      }
      try {
        return resolve(stdout.trim() ? JSON.parse(stdout) : {});
      } catch (e) {
        return reject(new Error('AWS 返回了非 JSON 内容：' + stdout.slice(0, 120)));
      }
    });
  });
}

/** 跑一条只返回纯文本的 aws 命令（如 configure get） */
function awsText(args, { timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(CLI, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(((stderr || '').trim() || err.message).split('\n').pop()));
      resolve((stdout || '').trim());
    });
  });
}

function profileArgs(profile) {
  return profile ? ['--profile', profile] : [];
}

/**
 * 是「我的凭据坏了」还是「目标主机有问题」？
 * 凭据类错误绝不能算主机失联 —— 否则一次 session 过期，
 * 所有 AWS 主机都会集体显示离线，报一堆假告警。
 */
function isAuthError(e) {
  const m = String((e && e.message) || '');
  return /会话已过期|没有可用凭据|Unable to locate credentials|NoCredentialProviders|InvalidClientTokenId|ExpiredToken|SignatureDoesNotMatch|UnrecognizedClientException|security token included in the request is (invalid|expired)/i.test(m);
}

/**
 * 容错包装：Cost Explorer 对并发很敏感，稍一并发就返回 Rate exceeded。
 * 限流/瞬时错误退避重试一次，仍失败就返回 fallback，绝不让一个附加指标拖垮整张账单。
 */
async function awsSoft(args, fallback, { retries = 1, delayMs = 1600 } = {}) {
  for (let i = 0; i <= retries; i++) {
    try {
      return await aws(args);
    } catch (e) {
      const msg = String(e.message || '');
      const transient = /Rate exceeded|Throttl|Too Many Requests|RequestLimitExceeded|ServiceUnavailable|Internal (error|failure)|timed out|ETIMEDOUT/i.test(msg);
      if (i < retries && transient) {
        await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
        continue;
      }
      return fallback;
    }
  }
  return fallback;
}

/** 账号与环境概览：CLI 是否可用、凭据是否有效、默认区域 */
async function status(profile) {
  const out = { cli: true, auth: false, account: null, arn: null, region: null };
  try {
    const id = await aws(['sts', 'get-caller-identity', ...profileArgs(profile)], { timeout: 20000 });
    out.auth = true;
    out.account = id.Account;
    out.arn = id.Arn;
  } catch (e) {
    out.error = e.message;
  }
  try {
    const cfg = await awsText(['configure', 'get', 'region', ...profileArgs(profile)]);
    out.region = cfg || null;
  } catch (_) { /* 忽略，区域可手动指定 */ }
  return out;
}

/** 所有已开通区域（describe-regions 必须在 us-east-1 调） */
async function regions() {
  const d = await aws(['ec2', 'describe-regions', '--region', 'us-east-1',
    '--filters', 'Name=opt-in-status,Values=opt-in-not-required,opted-in']);
  return (d.Regions || []).map((r) => r.RegionName).sort();
}

/** 列出某区域的 EC2 实例（含已停机），归一化成面板要的字段 */
async function listInstances(region, profile) {
  const d = await aws(['ec2', 'describe-instances', '--region', region, ...profileArgs(profile)]);
  const out = [];
  for (const r of d.Reservations || []) {
    for (const i of r.Instances || []) {
      const nameTag = (i.Tags || []).find((t) => t.Key === 'Name');
      out.push({
        instanceId: i.InstanceId,
        region,
        type: i.InstanceType,
        state: i.State && i.State.Name,
        name: nameTag ? nameTag.Value : i.InstanceId,
        launchTime: i.LaunchTime,
        publicIp: i.PublicIpAddress || '',
        privateIp: i.PrivateIpAddress || '',
        az: i.Placement && i.Placement.AvailabilityZone,
        imageId: i.ImageId,
        keyName: i.KeyName || '',
        tags: (i.Tags || []).reduce((a, t) => { a[t.Key] = t.Value; return a; }, {})
      });
    }
  }
  return out;
}

const specCache = new Map();

/** 实例规格：vCPU / 内存，走 describe-instance-types，按类型缓存 */
async function instanceSpecs(type, region) {
  if (specCache.has(type)) return specCache.get(type);
  const d = await aws(['ec2', 'describe-instance-types', '--instance-types', type, '--region', region]);
  const t = (d.InstanceTypes || [])[0] || {};
  const spec = {
    vcpu: (t.VCpuInfo && t.VCpuInfo.DefaultVCpus) || 0,
    ramGB: t.MemoryInfo ? +(t.MemoryInfo.SizeInMiB / 1024).toFixed(1) : 0,
    diskGB: 0,
    gpu: (t.GpuInfo && t.GpuInfo.Gpus && t.GpuInfo.Gpus.length)
      ? t.GpuInfo.Gpus.map((g) => g.Name).join(' ×')
      : ''
  };
  specCache.set(type, spec);
  return spec;
}

function iso(d) { return new Date(d).toISOString().replace(/\.\d+Z$/, 'Z'); }

/** 实例挂载的 EBS 总容量（GB）。describe-instance-types 只给实例存储，EBS 盘要单独查 */
async function volumeSizeGB(instanceId, region, profile) {
  const d = await aws(['ec2', 'describe-volumes', '--region', region, ...profileArgs(profile),
    '--filters', 'Name=attachment.instance-id,Values=' + instanceId]);
  let total = 0;
  for (const v of d.Volumes || []) total += Number(v.Size) || 0;
  return total || null;
}

/** CloudWatch 取最近 N 分钟的平均值（EC2 没有内存/磁盘的默认指标） */
async function instanceMetrics(instanceId, region, profile, minutes = 15) {
  const end = new Date();
  const start = new Date(end.getTime() - minutes * 60000);
  const dims = 'Name=InstanceId,Value=' + instanceId;
  const one = async (metricName, stat) => {
    try {
      const d = await aws(['cloudwatch', 'get-metric-statistics', '--region', region,
        ...profileArgs(profile),
        '--namespace', 'AWS/EC2', '--metric-name', metricName,
        '--dimensions', dims,
        '--start-time', iso(start), '--end-time', iso(end),
        '--period', '300', '--statistics', stat]);
      const pts = (d.Datapoints || []).sort((a, b) => new Date(a.Timestamp) - new Date(b.Timestamp));
      if (!pts.length) return null;
      const v = pts[pts.length - 1][stat];
      return v == null ? null : Number(v);
    } catch (e) {
      // 凭据问题必须往外抛：否则会被当成「没数据」，把主机误判成失联
      if (isAuthError(e)) throw e;
      return null;
    }
  };

  const [cpu, netIn, netOut] = await Promise.all([
    one('CPUUtilization', 'Average'),
    one('NetworkIn', 'Average'),
    one('NetworkOut', 'Average')
  ]);

  return {
    cpu: cpu == null ? null : +cpu.toFixed(1),
    // NetworkIn 单位 bytes/s，面板按 KB/s 显示
    netIn: netIn == null ? null : +(netIn / 1024).toFixed(1),
    netOut: netOut == null ? null : +(netOut / 1024).toFixed(1),
    // EC2 默认指标里没有内存/磁盘占用，需要装 CloudWatch Agent 才有
    mem: null,
    disk: null
  };
}

/** Cost Explorer：本月消耗（毛额）+ 抵扣 + 净额 + 按服务 + 日趋势 + 抵扣金余额（CE 全局端点固定在 us-east-1） */
async function costs(profile, days = 35) {
  const now = new Date();
  // 必须用 UTC 算月初：本地 GMT+8 的 12-01 00:00 转成 UTC 会落到 11-30，
  // Cost Explorer 就会把窗口拆成「11-30」和「12-01 起」两段，同一服务返回两次。
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const fmt = (d) => d.toISOString().slice(0, 10);
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const dayOfMonth = now.getUTCDate();

  const base = ['ce', 'get-cost-and-usage', '--region', 'us-east-1', ...profileArgs(profile),
    '--metrics', 'UnblendedCost'];

  // 关键：CE 默认把 Credit 抵扣摊回各个服务，按服务单维度分组得到的其实是「净额」（全 0）。
  // 要还原控制台那种毛额口径，必须同时按 SERVICE + RECORD_TYPE 双维度分组。
  const monthGroups = await aws([...base, '--time-period', `Start=${fmt(monthStart)},End=${fmt(end)}`,
    '--granularity', 'MONTHLY',
    '--group-by', 'Type=DIMENSION,Key=SERVICE', 'Type=DIMENSION,Key=RECORD_TYPE']);

  const trendStart = new Date(now.getTime() - days * 86400000);
  const trend = await aws([...base, '--time-period', `Start=${fmt(trendStart)},End=${fmt(end)}`,
    '--granularity', 'DAILY', '--group-by', 'Type=DIMENSION,Key=RECORD_TYPE']);

  const num = (r) => Number(((r && r.Metrics && r.Metrics.UnblendedCost) || {}).Amount || 0);

  let gross = 0;      // 抵扣前消耗
  let creditUsed = 0; // 本月抵扣掉的部分
  const svcMap = new Map();
  for (const r of monthGroups.ResultsByTime || []) {
    for (const g of r.Groups || []) {
      const svc = (g.Keys && g.Keys[0]) || '其他';
      const type = (g.Keys && g.Keys[1]) || 'Usage';
      const amt = num(g);
      if (type === 'Credit') { creditUsed += amt; continue; }
      if (type === 'Tax' || type === 'Fee' || type === 'Refund') { gross += amt; continue; }
      gross += amt;
      svcMap.set(svc, (svcMap.get(svc) || 0) + amt);
    }
  }
  const byService = [...svcMap]
    .map(([service, amt]) => ({ service, amount: +amt.toFixed(2) }))
    .filter((x) => x.amount > 0.005)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 12);

  // 日趋势同样要只看 Usage，否则画出来是抵扣后的 0
  const daily = ((trend.ResultsByTime || []).map((r) => {
    let v = 0;
    const groups = r.Groups || [];
    if (groups.length) {
      for (const g of groups) {
        const type = (g.Keys && g.Keys[0]) || 'Usage';
        if (type === 'Credit') continue;
        v += num(g);
      }
    } else v = num(r);
    return { date: r.TimePeriod.Start, amount: +v.toFixed(2) };
  }));

  const net = Math.abs(+(gross + creditUsed).toFixed(2)) < 0.005 ? 0 : +(gross + creditUsed).toFixed(2);

  // 预测月末：官方 get-cost-forecast 的当月 MeanValue 是「剩余天数」的预测，
  // 加上已发生的毛额才是整月预估（控制台同口径）。
  let forecast = dayOfMonth > 0 ? +((gross / dayOfMonth) * daysInMonth).toFixed(2) : 0;
  let forecastSource = 'linear';
  try {
    const fc = await aws(['ce', 'get-cost-forecast', '--region', 'us-east-1', ...profileArgs(profile),
      '--time-period', `Start=${fmt(now)},End=${fmt(end)}`,
      '--metric', 'UNBLENDED_COST', '--granularity', 'MONTHLY']);
    const cur = (fc.ForecastResultsByTime || [])
      .find((r) => (r.TimePeriod || {}).Start === fmt(monthStart));
    if (cur && cur.MeanValue != null) {
      forecast = +(gross + Number(cur.MeanValue)).toFixed(2);
      forecastSource = 'cost-explorer';
    }
  } catch (_) { /* 无 forecast 权限就退回线性外推 */ }

  // 账号号只取一次，后面的账单类接口共用
  let account = null;
  try { account = (await aws(['sts', 'get-caller-identity', ...profileArgs(profile)])).Account; } catch (_) { /* 取不到就只影响依赖账号号的接口 */ }

  const monthWindow = `Start=${fmt(monthStart)},End=${fmt(end)}`;
  const ceCommon = ['ce', 'get-cost-and-usage', '--region', 'us-east-1', ...profileArgs(profile), '--time-period', monthWindow, '--granularity', 'MONTHLY'];

  // 四类附加数据并行拉取，任何一个失败都不影响主账单
  const [budgetR, usageR, regionR, freeR] = await Promise.allSettled([
    // 预算进度（budgets:DescribeBudgets）
    (async () => {
      if (!account) return null;
      const bd = await awsSoft(['budgets', 'describe-budgets', '--account-id', account], { Budgets: [] });
      const b = (bd.Budgets || []).find((x) => x.TimeUnit === 'MONTHLY') || (bd.Budgets || [])[0];
      if (!b) return null;
      const limit = Number((b.BudgetLimit || {}).Amount || 0);
      const actual = Number(((b.CalculatedSpend || {}).ActualSpend || {}).Amount || 0);
      const fcast = Number(((b.CalculatedSpend || {}).ForecastedSpend || {}).Amount || 0);
      return {
        name: b.BudgetName || '月度预算',
        limit,
        actual: +actual.toFixed(2),
        forecast: +fcast.toFixed(2),
        pct: limit > 0 ? +((actual / limit) * 100).toFixed(1) : null,
        unit: (b.BudgetLimit || {}).Unit || 'USD'
      };
    })(),
    // 用量明细：费用与数量要分两次查（该 API 不接受两个 metric 混合），且必须串行避开限流
    (async () => {
      // 毛额同样必须 USAGE_TYPE + RECORD_TYPE 双维度：单维度会让 Credit 摊回、金额归零
      const costRes = await awsSoft([...ceCommon, '--metrics', 'UnblendedCost',
        '--group-by', 'Type=DIMENSION,Key=USAGE_TYPE', 'Type=DIMENSION,Key=RECORD_TYPE'], { ResultsByTime: [] });
      const qtyRes = await awsSoft([...ceCommon, '--metrics', 'UsageQuantity',
        '--group-by', 'Type=DIMENSION,Key=USAGE_TYPE'], { ResultsByTime: [] });
      const qtyMap = new Map();
      for (const r of qtyRes.ResultsByTime || []) {
        for (const g of r.Groups || []) {
          const q = g.Metrics.UsageQuantity || {};
          qtyMap.set(g.Keys[0], { qty: +Number(q.Amount || 0).toFixed(1), unit: q.Unit || '' });
        }
      }
      const rows = [];
      for (const r of costRes.ResultsByTime || []) {
        for (const g of r.Groups || []) {
          const key = g.Keys[0];
          const rec = g.Keys[1] || 'Usage';
          if (rec !== 'Usage') continue;
          const amt = Number(((g.Metrics || {}).UnblendedCost || {}).Amount || 0);
          if (amt <= 0.001) continue;
          const q = qtyMap.get(key) || {};
          rows.push({ type: key, amount: +amt.toFixed(2), qty: q.qty ?? null, unit: q.unit || '' });
        }
      }
      return rows.sort((a, b) => b.amount - a.amount).slice(0, 8);
    })(),
    // 区域拆分：同样要 REGION + RECORD_TYPE 双维度，否则抵扣摊回后全是 0
    (async () => {
      const res = await awsSoft([...ceCommon, '--metrics', 'UnblendedCost',
        '--group-by', 'Type=DIMENSION,Key=REGION', 'Type=DIMENSION,Key=RECORD_TYPE'], { ResultsByTime: [] });
      const map = new Map();
      for (const r of res.ResultsByTime || []) {
        for (const g of r.Groups || []) {
          const region = g.Keys[0];
          const type = g.Keys[1] || 'Usage';
          if (type !== 'Usage') continue;
          map.set(region, (map.get(region) || 0) + Number(((g.Metrics || {}).UnblendedCost || {}).Amount || 0));
        }
      }
      return [...map]
        .map(([region, amt]) => ({ region, amount: +amt.toFixed(2) }))
        .filter((x) => x.amount > 0.005)
        .sort((a, b) => b.amount - a.amount);
    })(),
    // Free Tier 额度使用率（freetier:GetFreeTierUsage）
    (async () => {
      const ft = await awsSoft(['freetier', 'get-free-tier-usage', '--region', 'us-east-1', ...profileArgs(profile)], { freeTierUsages: [] });
      return (ft.freeTierUsages || [])
        .map((x) => ({
          service: x.service || '',
          usageType: x.usageType || '',
          actual: +Number(x.actualUsageAmount || 0).toFixed(3),
          limit: +Number(x.limit || 0).toFixed(2),
          unit: x.unit || '',
          freeType: x.freeTierType || ''
        }))
        .filter((x) => x.limit > 0)
        .sort((a, b) => b.actual / b.limit - a.actual / a.limit)
        .slice(0, 6);
    })()
  ]);

  const budget = budgetR.status === 'fulfilled' ? budgetR.value : null;
  const usageTop = usageR.status === 'fulfilled' ? usageR.value : [];
  const byRegion = regionR.status === 'fulfilled' ? regionR.value : [];
  const freeTier = freeR.status === 'fulfilled' ? freeR.value : [];

  // 抵扣金余额（AWS Billing API，需要 billing:GetCredits）
  let creditBalance = null;
  let creditItems = [];
  let creditError = null;
  try {
    if (!account) throw new Error('取不到账号号，无法查询抵扣金');
    const cr = await aws(['billing', 'get-credits', '--account-id', account,
      '--start-date', fmt(monthStart)]);
    const list = cr.credits || [];
    creditBalance = +list.reduce((a, c) => a + Number((c.remainingAmount || {}).currencyAmount || 0), 0).toFixed(2);
    creditItems = list
      .filter((c) => c.creditStatus === 'ENABLED')
      .map((c) => ({
        description: c.description || c.creditType || '抵扣金',
        remaining: +Number((c.remainingAmount || {}).currencyAmount || 0).toFixed(2),
        initial: +Number((c.initialAmount || {}).currencyAmount || 0).toFixed(2),
        endDate: (c.endDate || '').slice(0, 10)
      }))
      .sort((a, b) => b.remaining - a.remaining);
  } catch (e) {
    creditError = e.message;
  }

  return {
    currency: 'USD',
    month: fmt(monthStart).slice(0, 7),
    gross: +gross.toFixed(2),
    creditUsed: +Math.abs(creditUsed).toFixed(2),
    net,
    forecast,
    forecastSource,
    byService,
    byRegion,
    usageTop,
    budget,
    freeTier,
    daily,
    creditBalance,
    creditItems,
    creditError,
    updatedAt: new Date().toISOString()
  };
}

/** 单台实例的实时采集，返回结构与 SSH/InstaBox 一致 */
async function probeAws(host) {
  const started = Date.now();
  const id = (host.awsInstanceId || '').trim();
  const region = (host.awsRegion || '').trim();
  if (!id || !region) {
    return { ok: false, error: '缺少 instanceId 或 region', at: new Date().toISOString(), durationMs: 0 };
  }
  try {
    const m = await instanceMetrics(id, region, host.awsProfile || '');
    if (m.cpu == null && m.netIn == null) {
      return {
        ok: false,
        error: 'CloudWatch 暂无该实例的指标（刚启动或已停机的实例要等 5-10 分钟）',
        at: new Date().toISOString(),
        durationMs: Date.now() - started
      };
    }
    return {
      ok: true,
      hostname: id,
      cpu: m.cpu,
      netIn: m.netIn,
      netOut: m.netOut,
      mem: null,
      disk: null,
      cpus: (host.specs && host.specs.vcpu) || null,
      via: 'aws-cloudwatch',
      at: new Date().toISOString(),
      durationMs: Date.now() - started
    };
  } catch (e) {
    // 凭据过期 ≠ 主机失联：标记 noHostFault，调用方据此保持原状态并单独提示
    if (isAuthError(e)) {
      return {
        ok: false,
        noHostFault: true,
        code: 'AWS_AUTH',
        error: e.message,
        hint: 'AWS 采集凭据已过期，与主机状态无关；重新 `aws login` 后自动恢复',
        at: new Date().toISOString(),
        durationMs: Date.now() - started
      };
    }
    return { ok: false, error: e.message, at: new Date().toISOString(), durationMs: Date.now() - started };
  }
}

module.exports = { status, regions, listInstances, instanceSpecs, instanceMetrics, volumeSizeGB, costs, probeAws, aws, awsText, isAuthError, CLI };
