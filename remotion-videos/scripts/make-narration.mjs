// 生成中文解说旁白：每段单独合成为 MP3，供 ffmpeg 按场景时间轴精确对位。
// 语音：zh-CN-YunyangNeural（专业可靠男声）
// 文案按场景时长精简：片头/片尾 4 秒，中间每段 5 秒（约每秒 4.5 字）
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.resolve(__dirname, '../public');
const EDGE = 'C:/Users/nanre/.workbuddy/binaries/python/versions/3.13.12/Scripts/edge-tts.exe';
const VOICE = 'zh-CN-YunyangNeural';

// 每段旁白：id + 文案（严格控制在对应场景时长内）
const SEGMENTS = [
  { id: '00-intro',    text: '欢迎来到 CloudDeck，多云主机与成本控制台。' },
  { id: '01-overview', text: '总览页一屏掌握主机状态、本月支出和活跃告警。' },
  { id: '02-hosts',    text: '按服务商和状态筛选，实时查看每台机器的资源水位。' },
  { id: '03-detail',   text: '点开主机，看实时曲线、进程排名和成本明细。' },
  { id: '04-billing',  text: '账单页清晰呈现三十天趋势、成本构成与预算执行。' },
  { id: '05-alerts',   text: '告警分三级，阈值规则和当前最大值一目了然。' },
  { id: '06-settings', text: '设置采集与预算，数据全部存在本地不上传。' },
  { id: '07-outro',    text: '零依赖，数据本地。CloudDeck，看清你的每一朵云。' },
];

for (const seg of SEGMENTS) {
  const out = path.join(PUBLIC, `narration-${seg.id}.mp3`);
  execFileSync(EDGE, [
    '--voice', VOICE,
    '--rate', seg.id === '07-outro' ? '+12%' : '+8%',
    '--text', seg.text,
    '--write-media', out,
  ], { stdio: 'inherit' });
  console.log('  ✓', seg.id);
}
console.log('ALL NARRATION SEGMENTS DONE');
