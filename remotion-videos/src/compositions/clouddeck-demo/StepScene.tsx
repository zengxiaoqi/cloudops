import React from 'react';
import {
  AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig,
  interpolate, spring,
} from 'remotion';
import { BRAND, TYPO, Step, sceneOpacity } from './theme';

// 截图以 1600x1000 CSS 像素截取，这里按展示窗口尺寸等比缩放
const WIN = { x: 84, y: 112, w: 1232, h: 770 }; // 1.6 比例
const SRC_W = 1600;
const S = WIN.w / SRC_W;

export const StepScene: React.FC<{ step: Step; index: number; total: number; duration: number }> = ({
  step, index, total, duration,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const opacity = sceneOpacity(frame, duration, 12);

  // Ken Burns：缓慢放大 + 轻微平移，让静态截图有镜头推进感
  const ken = interpolate(frame, [0, duration], [1.015, 1.055], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const panX = interpolate(frame, [0, duration], [0, -14], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });

  // 高亮框：进场弹性出现 + 呼吸感描边
  const ring = spring({ frame: frame - 16, fps, config: { damping: 18, stiffness: 90 } });
  const ringScale = 0.92 + 0.08 * Math.max(0, Math.min(1, ring));
  const pulse = 0.55 + 0.45 * Math.sin((frame / fps) * 2.2);

  // 右侧文字逐个浮现
  const badge = spring({ frame: frame - 4, fps, config: { damping: 14, stiffness: 140 } });
  const reveal = (start: number) => interpolate(frame, [start, start + 16], [0, 1], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const titleY = interpolate(frame, [12, 30], [22, 0], {
    extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });

  const progress = (index + 1) / total;

  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bg, opacity, fontFamily: TYPO.font }}>
      {/* 顶部品牌条 */}
      <div style={{
        position: 'absolute', left: 84, top: 40, right: 84,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div style={{
            width: 34, height: 34, borderRadius: 10,
            background: `linear-gradient(145deg, ${BRAND.primary}, #6a5cff)`,
          }} />
          <span style={{ color: BRAND.text, fontSize: 26, fontWeight: 700 }}>CloudDeck</span>
          <span style={{ color: BRAND.textDim, fontSize: 22 }}>/ 操作导览</span>
        </div>
        <div style={{ color: BRAND.textDim, fontSize: 24, fontWeight: 600, letterSpacing: 2 }}>
          {String(index + 1).padStart(2, '0')} <span style={{ color: BRAND.line }}>/</span> {String(total).padStart(2, '0')}
        </div>
      </div>

      {/* 截图窗口 */}
      <div style={{
        position: 'absolute', left: WIN.x, top: WIN.y, width: WIN.w, height: WIN.h,
        borderRadius: 18, overflow: 'hidden',
        border: `1px solid ${BRAND.line}`,
        background: BRAND.panel,
        boxShadow: '0 30px 80px rgba(0,0,0,0.55)',
      }}>
        <Img
          src={staticFile(step.file)}
          style={{
            width: '100%', height: '100%', objectFit: 'cover',
            transform: `scale(${ken}) translateX(${panX}px)`,
            transformOrigin: 'center',
          }}
        />
        {/* 高亮聚焦框 */}
        <div style={{
          position: 'absolute',
          left: step.highlight.left * S,
          top: step.highlight.top * S,
          width: step.highlight.width * S,
          height: step.highlight.height * S,
          transform: `scale(${ringScale})`,
          border: `3px solid rgba(76,141,255,${0.55 + 0.4 * pulse})`,
          borderRadius: 14,
          boxShadow: `0 0 0 4px rgba(76,141,255,0.12), 0 0 34px rgba(76,141,255,${0.35 * pulse})`,
          pointerEvents: 'none',
        }}>
          <div style={{
            position: 'absolute', left: -3, top: -34,
            background: BRAND.primary, color: '#fff',
            fontSize: 18, fontWeight: 700, padding: '5px 12px', borderRadius: 8,
          }}>重点关注</div>
        </div>
      </div>

      {/* 右侧讲解面板 */}
      <div style={{
        position: 'absolute', left: 1370, top: WIN.y, width: 470,
        display: 'flex', flexDirection: 'column',
      }}>
        <div style={{
          transform: `scale(${badge})`, transformOrigin: 'left center',
          width: 104, height: 104, borderRadius: 26,
          background: `linear-gradient(145deg, ${BRAND.primary}, #6a5cff)`,
          display: 'grid', placeItems: 'center',
          fontSize: 50, fontWeight: 800, color: '#fff',
          boxShadow: '0 14px 40px rgba(76,141,255,0.4)',
        }}>{step.n}</div>

        <div style={{
          opacity: reveal(12), transform: `translateY(${titleY}px)`,
          marginTop: 38, fontSize: 44, fontWeight: 800, color: BRAND.text,
          lineHeight: 1.32,
        }}>{step.title}</div>

        <div style={{
          opacity: reveal(22), marginTop: 24,
          fontSize: 26, lineHeight: 1.7, color: BRAND.textDim,
        }}>{step.desc}</div>

        <div style={{ marginTop: 34, display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {step.tags.map((tag, i) => (
            <div key={tag} style={{
              opacity: reveal(30 + i * 5),
              padding: '10px 18px', borderRadius: 999,
              border: `1px solid ${BRAND.line}`,
              background: BRAND.panelSoft,
              color: i === 0 ? BRAND.green : BRAND.text,
              fontSize: 21, fontWeight: 600,
            }}>{tag}</div>
          ))}
        </div>

        <div style={{
          marginTop: 44, display: 'flex', alignItems: 'center', gap: 10,
          fontFamily: TYPO.mono, fontSize: 18, color: BRAND.textDim,
        }}>
          <span style={{ width: 8, height: 8, borderRadius: 4, background: BRAND.green }} />
          127.0.0.1:7788/#/{step.view}
        </div>
      </div>

      {/* 底部进度条 */}
      <div style={{
        position: 'absolute', left: 84, right: 84, bottom: 44,
        height: 6, borderRadius: 3, background: BRAND.line, overflow: 'hidden',
      }}>
        <div style={{
          width: `${progress * 100}%`, height: '100%', borderRadius: 3,
          background: `linear-gradient(90deg, ${BRAND.primary}, ${BRAND.green})`,
        }} />
      </div>
    </AbsoluteFill>
  );
};
