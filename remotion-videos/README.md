# CloudDeck 操作导览视频（Remotion 源码）

`docs/demo/` 下的 GIF / MP4 由本目录代码生成。想改文案、换截图或调整节奏，改完重新渲染即可。

## 目录

- `public/shots/` —— 六个界面的真实截图（playwright 从本地服务截取）
- `src/compositions/clouddeck-demo/theme.ts` —— **可编辑常量**：标题文案、标签、高亮框、时长都在这里
- `src/compositions/clouddeck-demo/*.tsx` —— 片头 / 分步展示 / 片尾组件
- `scripts/capture-shots.mjs` —— 重新采集截图
- `scripts/make-gif.mjs` —— MP4 转 README 用的 GIF
- `scripts/make-bgm.py` —— 程序化合成 38 秒科技感 BGM（numpy，输出到 `public/bgm.wav`，零版权风险）
- `scripts/make-narration.mjs` —— 用 edge-tts 合成 8 段中文解说（zh-CN-YunyangNeural 男声），输出到 `public/narration-*.mp3`
- `scripts/mix-audio.mjs` —— 把 8 段旁白按场景时间轴对位、与 BGM 混音，产出完整音轨；`docs/demo` 的 MP4 用它混流
- `VideoComposition.tsx` 用两条 `<Audio>` 分轨加载 BGM 与纯旁白（`public/narration-full.wav`）

## 重新生成

```bash
# 0. 先在本项目根目录启动面板（另一个终端）
cd .. && node server.js

# 1. 重新采集截图（可选）
npm run shots

# 2. 生成 BGM（numpy，需 python3 + numpy）
python scripts/make-bgm.py

# 3. 生成中文旁白 8 段 + 混音（需 edge-tts：pip install edge-tts）
node scripts/make-narration.mjs
node scripts/mix-audio.mjs
cp out/narration-only.wav public/narration-full.wav

# 4. 渲染 MP4（Audio 组件已分轨接入 BGM 与旁白；用系统 Chrome 避免下载 Headless Shell）
npx remotion render src/index.ts clouddeck-demo out/clouddeck-demo.mp4 \
  --browser-executable="/c/Program Files/Google/Chrome/Application/chrome.exe"

# 5. 生成 README 用的 GIF（GIF 无音轨，这是格式限制；MP4 带旁白 + 音乐）
npm run gif

# 6. 拷到 README 引用位置
cp out/clouddeck-demo.mp4 out/clouddeck-demo.gif ../docs/demo/
```

## 参数

- 分辨率 1920×1080，30fps，38 秒（1140 帧）
- 片头 4s + 六步各 5s + 片尾 4s
- GIF：640px 宽 / 8fps / 96 色，约 7 MB
