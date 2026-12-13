import React from 'react';
import { AbsoluteFill, useCurrentFrame, useVideoConfig, interpolate, spring } from 'remotion';
import { BRAND, TYPO, sceneOpacity } from './theme';

export const IntroScene: React.FC<{ duration: number }> = ({ duration }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const opacity = sceneOpacity(frame, duration, 14);

  const logoScale = spring({ frame, fps, config: { damping: 14, stiffness: 120 } });
  const titleY = interpolate(frame, [6, 26], [34, 0], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const titleOpacity = interpolate(frame, [6, 24], [0, 1], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const subOpacity = interpolate(frame, [20, 38], [0, 1], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const lineScale = interpolate(frame, [30, 52], [0, 1], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const chipsOpacity = interpolate(frame, [42, 62], [0, 1], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });

  const chips = ['AWS', 'Altare', 'InstaBox', 'Kaggle', 'Simular', '自建 VPS'];

  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bg, opacity, fontFamily: TYPO.font, justifyContent: 'center', alignItems: 'center' }}>
      {/* 背景柔光 */}
      <div style={{
        position: 'absolute', width: 1100, height: 1100, borderRadius: '50%',
        background: `radial-gradient(circle, rgba(76,141,255,0.18) 0%, rgba(76,141,255,0) 62%)`,
        top: -320,
      }} />
      <div style={{
        position: 'absolute', width: 900, height: 900, borderRadius: '50%',
        background: `radial-gradient(circle, rgba(47,216,160,0.10) 0%, rgba(47,216,160,0) 62%)`,
        bottom: -380, right: -180,
      }} />

      {/* Logo 徽标 */}
      <div style={{
        transform: `scale(${logoScale})`,
        width: 116, height: 116, borderRadius: 30,
        background: `linear-gradient(145deg, ${BRAND.primary}, #6a5cff)`,
        display: 'grid', placeItems: 'center',
        boxShadow: '0 18px 60px rgba(76,141,255,0.45)',
        marginBottom: 42,
      }}>
        <svg width="62" height="62" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M17.5 19H6.5a4.5 4.5 0 0 1-.6-8.96 6 6 0 0 1 11.56-.6A4.3 4.3 0 0 1 17.5 19Z" />
          <path d="M9 15.5h6M9.8 12.5h4.4" />
        </svg>
      </div>

      {/* 主标题 */}
      <div style={{
        opacity: titleOpacity,
        transform: `translateY(${titleY}px)`,
        fontSize: 104, fontWeight: 800, color: BRAND.text,
        letterSpacing: 2, lineHeight: 1.1,
      }}>
        CloudDeck
      </div>

      {/* 分隔线 */}
      <div style={{
        width: 420 * lineScale, height: 4, borderRadius: 4, marginTop: 26,
        background: `linear-gradient(90deg, ${BRAND.primary}, ${BRAND.green})`,
      }} />

      {/* 副标题 */}
      <div style={{
        opacity: subOpacity, marginTop: 30,
        fontSize: 40, fontWeight: 600, color: BRAND.textDim, letterSpacing: 4,
      }}>
        多云主机控制台 · 操作导览
      </div>

      {/* 服务商标签 */}
      <div style={{ opacity: chipsOpacity, marginTop: 54, display: 'flex', gap: 14 }}>
        {chips.map((c) => (
          <div key={c} style={{
            padding: '12px 22px', borderRadius: 999,
            border: `1px solid ${BRAND.line}`,
            background: BRAND.panelSoft,
            color: BRAND.text, fontSize: 22, fontWeight: 600,
          }}>{c}</div>
        ))}
      </div>
    </AbsoluteFill>
  );
};
