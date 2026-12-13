import React from 'react';
import { Composition } from 'remotion';
import { CloudDeckDemoComposition } from './compositions/clouddeck-demo/VideoComposition';
import { TIMING } from './compositions/clouddeck-demo/theme';

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="clouddeck-demo"
      component={CloudDeckDemoComposition}
      durationInFrames={TIMING.total}
      fps={TIMING.fps}
      width={1920}
      height={1080}
    />
  );
};
