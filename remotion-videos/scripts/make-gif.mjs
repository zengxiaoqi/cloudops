// 把渲染好的 MP4 转成适合 README 内联预览的 GIF：
// 缩到 960px 宽、12fps，体积可控又能看清操作。
import { execFileSync } from 'node:child_process';

const IN = 'out/clouddeck-demo.mp4';
const OUT = 'out/clouddeck-demo.gif';

// 高画质调色板方案：先生成调色板，再用它量化，颜色更准
execFileSync('ffmpeg', [
  '-y', '-i', IN,
  '-vf', 'fps=12,scale=960:-1:flags=lanczos,palettegen=max_colors=192',
  'out/palette.png',
], { stdio: 'inherit' });

execFileSync('ffmpeg', [
  '-y', '-i', IN,
  '-i', 'out/palette.png',
  '-lavfi', 'fps=12,scale=960:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=sierra2_4a',
  '-loop', '0',
  OUT,
], { stdio: 'inherit' });

console.log('GIF DONE:', OUT);
