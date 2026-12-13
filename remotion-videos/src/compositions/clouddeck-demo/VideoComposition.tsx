import React from 'react';
import { AbsoluteFill, Audio, Sequence, staticFile } from 'remotion';
import { BRAND, STEPS, TIMING } from './theme';
import { IntroScene } from './IntroScene';
import { StepScene } from './StepScene';
import { OutroScene } from './OutroScene';

export const CloudDeckDemoComposition: React.FC = () => {
  let cursor = 0;
  const introFrom = cursor;
  cursor += TIMING.intro;

  const stepSeqs = STEPS.map((step, i) => {
    const from = cursor;
    cursor += TIMING.step;
    return { step, i, from };
  });

  const outroFrom = cursor;

  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bg }}>
      {/* BGM：程序化合成的科技感背景音乐，音量 0.32 */}
      <Audio src={staticFile('bgm.wav')} volume={0.32} />
      {/* 中文解说旁白：8 段按场景时间轴对位后混成一条完整音轨（见 scripts/make-narration.mjs + mix-audio.mjs） */}
      <Audio src={staticFile('narration-full.wav')} volume={0.55} />

      <Sequence from={introFrom} durationInFrames={TIMING.intro} layout="none">
        <IntroScene duration={TIMING.intro} />
      </Sequence>

      {stepSeqs.map(({ step, i, from }) => (
        <Sequence key={step.n} from={from} durationInFrames={TIMING.step} layout="none">
          <StepScene step={step} index={i} total={STEPS.length} duration={TIMING.step} />
        </Sequence>
      ))}

      <Sequence from={outroFrom} durationInFrames={TIMING.outro} layout="none">
        <OutroScene duration={TIMING.outro} />
      </Sequence>
    </AbsoluteFill>
  );
};
