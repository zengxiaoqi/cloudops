import React from 'react';
import { AbsoluteFill, useCurrentFrame, useVideoConfig, interpolate, spring } from 'remotion';
import { BRAND, TYPO, TYPO as _T, sceneOpacity } from './theme';

export const OutroScene: React.FC<{ duration: number }> = ({ duration }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const opacity = sceneOpacity(frame, duration, 14);

  const scale = spring({ frame, fps, config: { damping: 15, stiffness: 110 } });
  const reveal = (start: number) => interpolate(frame, [start, start + 18], [0, 1], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const rise = (start: number) => interpolate(frame, [start, start + 20], [26, 0], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });

  const highlights = [
    ['零外部依赖', '只用 Node 内置模块'],
    ['数据留本地', 'data/store.json，不上传云端'],
    ['真实采集', 'SSH / InstaBox CLI 只读脚本'],
  ];

  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bg, opacity, fontFamily: TYPO.font, justifyContent: 'center', alignItems: 'center' }}>
      <div style={{
        position: 'absolute', width: 1200, height: 1200, borderRadius: '50%',
        background: `radial-gradient(circle, rgba(47,216,160,0.12) 0%, rgba(47,216,160,0) 60%)`,
        top: -400,
      }} />

      <div style={{ opacity: reveal(4), transform: `translateY(${rise(4)}px)`, fontSize: 34, color: BRAND.textDim, letterSpacing: 6, fontWeight: 600 }}>
        一屏看清所有云主机的
      </div>

      <div style={{
        opacity: reveal(10), transform: `translateY(${rise(10)}px) scale(${0.96 + 0.04 * scale})`,
        marginTop: 18, fontSize: 96, fontWeight: 800, color: BRAND.text,
      }}>
        资源水位 <span style={{ color: BRAND.primary }}>与钱</span>
      </div>

      <div style={{
        opacity: reveal(22), width: 300, height: 4, borderRadius: 4, marginTop: 32,
        background: `linear-gradient(90deg, ${BRAND.primary}, ${BRAND.green})`,
      }} />

      <div style={{ display: 'flex', gap: 22, marginTop: 56 }}>
        {highlights.map(([t, d], i) => (
          <div key={t} style={{
            opacity: reveal(30 + i * 8), transform: `translateY(${rise(30 + i * 8)}px)`,
            width: 320, padding: '28px 26px', borderRadius: 18,
            border: `1px solid ${BRAND.line}`, background: BRAND.panelSoft,
          }}>
            <div style={{ fontSize: 30, fontWeight: 800, color: i === 1 ? BRAND.green : BRAND.text }}>{t}</div>
            <div style={{ fontSize: 21, color: BRAND.textDim, marginTop: 12, lineHeight: 1.6 }}>{d}</div>
          </div>
        ))}
      </div>

      <div style={{
        opacity: reveal(60), marginTop: 64, fontFamily: TYPO.mono, fontSize: 26, color: BRAND.text,
        padding: '16px 32px', borderRadius: 12, border: `1px solid ${BRAND.line}`, background: BRAND.panel,
      }}>
        node server.js &nbsp;→&nbsp; http://127.0.0.1:7788
      </div>
    </AbsoluteFill>
  );
};
