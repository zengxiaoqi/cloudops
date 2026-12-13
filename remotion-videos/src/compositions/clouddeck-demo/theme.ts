// ============ 可编辑常量：改这里即可定制整支视频 ============

export const BRAND = {
  bg: '#0b1017',
  panel: '#111826',
  panelSoft: '#151e2e',
  line: '#26334a',
  primary: '#4c8dff', // CloudDeck 主蓝
  green: '#2fd8a0',
  amber: '#ffb64c',
  red: '#ff6b6b',
  text: '#e8eef7',
  textDim: '#8fa1bb',
};

export const TYPO = {
  font: '"Microsoft YaHei", "Segoe UI", "PingFang SC", sans-serif',
  mono: 'Consolas, "JetBrains Mono", monospace',
};

export const TIMING = {
  fps: 30,
  intro: 120, // 4s
  step: 150, // 5s each
  outro: 120, // 4s
  get total() {
    return this.intro + this.step * 6 + this.outro; // 1140 帧 = 38s
  },
};

// 截图在窗口内的高亮框位置（相对 1440x900 窗口的像素坐标）
export interface Highlight {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Step {
  n: string;
  view: string;
  file: string;
  title: string;
  desc: string;
  tags: string[];
  highlight: Highlight;
}

export const STEPS: Step[] = [
  {
    n: '01',
    view: 'overview',
    file: 'shots/01-overview.png',
    title: '总览 · 一屏掌握全局',
    desc: '主机总量 / 在线数、本月支出、预算执行与活跃告警集中呈现',
    tags: ['资源水位', '6 家服务商', '免费配额'],
    highlight: { left: 225, top: 108, width: 925, height: 155 },
  },
  {
    n: '02',
    view: 'hosts',
    file: 'shots/02-hosts.png',
    title: '云主机 · 资源水位一目了然',
    desc: '按服务商 / 状态 / 关键词筛选，卡片展示 CPU、内存、磁盘与实时曲线',
    tags: ['多维筛选', '5 分钟曲线', '月成本'],
    highlight: { left: 225, top: 100, width: 520, height: 52 },
  },
  {
    n: '03',
    view: 'hosts',
    file: 'shots/03-detail.png',
    title: '主机详情 · 深入单机',
    desc: '实时曲线、24 小时趋势、进程 TOP5、规格单价与近 14 天成本',
    tags: ['实测连接', '进程 TOP5', '成本明细'],
    highlight: { left: 935, top: 20, width: 505, height: 905 },
  },
  {
    n: '04',
    view: 'billing',
    file: 'shots/04-billing.png',
    title: '账单分析 · 成本结构清晰',
    desc: '30 天支出趋势、成本构成、按主机成本与各服务商预算执行',
    tags: ['日趋势', '成本构成', '预算执行'],
    highlight: { left: 235, top: 375, width: 735, height: 245 },
  },
  {
    n: '05',
    view: 'alerts',
    file: 'shots/05-alerts.png',
    title: '告警中心 · 异常即时可见',
    desc: '严重 / 警告 / 通知分级，阈值规则与当前最大值对照',
    tags: ['三级告警', '阈值规则', '资源 TOP5'],
    highlight: { left: 235, top: 375, width: 735, height: 295 },
  },
  {
    n: '06',
    view: 'settings',
    file: 'shots/06-settings.png',
    title: '设置 · 采集与安全可控',
    desc: 'SSH 自动采集、预算阈值、服务商月度预算与数据备份导出',
    tags: ['自动采集', '预算阈值', '本地存储'],
    highlight: { left: 225, top: 100, width: 730, height: 190 },
  },
];

// 通用：场景淡入淡出（叠在统一深色背景上形成柔和转场）
export const sceneOpacity = (frame: number, duration: number, fade = 12) =>
  Math.min(
    1,
    Math.max(0, frame / fade),
    Math.max(0, (duration - frame) / fade)
  );
