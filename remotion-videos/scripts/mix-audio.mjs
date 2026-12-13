// 把各段旁白按场景时间轴对位，与 BGM 混成一条完整音轨，再叠到 MP4 上。
// 场景时间轴（秒）：片头0 / 总览4 / 云主机9 / 详情14 / 账单19 / 告警24 / 设置29 / 片尾34
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.resolve(__dirname, '../public');
const OUT = path.resolve(__dirname, '../out');

const SEGMENTS = [
  { id: '00-intro',    start: 0.3 },
  { id: '01-overview', start: 4.2 },
  { id: '02-hosts',    start: 9.2 },
  { id: '03-detail',   start: 14.2 },
  { id: '04-billing',  start: 19.2 },
  { id: '05-alerts',   start: 24.2 },
  { id: '06-settings', start: 29.2 },
  { id: '07-outro',    start: 34.1 },
];

// 1) 构造 filter_complex：每段 MP3 延迟到起点，统一音量后混音
const inputs = [];
const filters = [];
let narrationLabels = [];
SEGMENTS.forEach((seg, i) => {
  inputs.push('-i', path.join(PUBLIC, `narration-${seg.id}.mp3`));
  const delayMs = Math.round(seg.start * 1000);
  filters.push(`[${i}:a]adelay=${delayMs}|${delayMs},volume=1.35[n${i}]`);
  narrationLabels.push(`[n${i}]`);
});

// 旁白混合（各段互不重叠，直接 amix）
const narrMix = `${narrationLabels.join('')}amix=inputs=${SEGMENTS.length}:duration=longest:normalize=0[narration]`;

// BGM 作为最后一路输入
const bgmIndex = SEGMENTS.length;
inputs.push('-i', path.join(PUBLIC, 'bgm.wav'));
filters.push(`[${bgmIndex}:a]volume=0.32[bgm]`);
filters.push(narrMix);
// 旁白 + BGM 混合
filters.push(`[narration][bgm]amix=inputs=2:duration=first:normalize=0[final]`);

const filterComplex = filters.join(';');

// 2) 生成完整音轨（38s）
const fullAudio = path.join(OUT, 'narration-full.wav');
execFileSync('ffmpeg', [
  '-y', ...inputs,
  '-filter_complex', filterComplex,
  '-map', '[final]',
  '-t', '38',
  '-ar', '44100', '-ac', '2',
  fullAudio,
], { stdio: 'inherit' });

console.log('FULL AUDIO:', fullAudio);

// 额外导出「纯旁白」音轨（不含 BGM），供 Remotion 源码分轨加载
const narrationOnly = path.join(OUT, 'narration-only.wav');
execFileSync('ffmpeg', [
  '-y', ...inputs,
  '-filter_complex', narrMix,
  '-map', '[narration]',
  '-t', '38',
  '-ar', '44100', '-ac', '2',
  narrationOnly,
], { stdio: 'inherit' });

console.log('NARRATION ONLY:', narrationOnly);

// 3) 把完整音轨叠到无声 MP4（用渲染原片）上
const SILENT_MP4 = path.join(OUT, 'clouddeck-demo.mp4'); // 原始无音轨版（若已被覆盖则用静音替换）
const FINAL_MP4 = path.join(OUT, 'clouddeck-demo-final.mp4');
execFileSync('ffmpeg', [
  '-y', '-i', SILENT_MP4, '-i', fullAudio,
  '-map', '0:v', '-map', '1:a',
  '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
  '-shortest', FINAL_MP4,
], { stdio: 'inherit' });

console.log('FINAL MP4:', FINAL_MP4);
