"""
程序化合成 38 秒科技感 BGM（零版权风险、无需联网）。
输出 WAV，供 Remotion <Audio> 或直接混入 MP4 使用。

结构（对齐视频节奏）：
  0-4s    片头：柔和 pad 渐入
  4-34s   六步展示：稳定的和弦 + 琶音 + 轻鼓点
  34-38s  片尾：渐出收尾
"""
import numpy as np
import wave
import os

SR = 44100
DUR = 38.0
N = int(SR * DUR)
t = np.arange(N) / SR

# ---- 音阶与和弦（A 小调五声，明亮而不甜腻的科技感）----
def note_hz(semitone_from_a4):
    return 440.0 * (2 ** (semitone_from_a4 / 12))

# 和弦进行：每 4 秒换一个，Am - F - C - G（相对 A4 的半音）
PROGRESSION = [
    [0, 3, 7],      # Am
    [-4, 0, 5],     # F
    [-9, -2, 3],    # C
    [-2, 2, 7],     # G
]
CHORD_LEN = 4.0  # 每个和弦 4 秒

# ---- 1) Pad 铺底：持续根音 drone + 和弦色彩音（音量平稳）----
# 持续 drone（A2 + E3），贯穿全程不中断，保证音量底盘稳定
drone = (np.sin(2 * np.pi * note_hz(-24) * t) * 0.30 +
         np.sin(2 * np.pi * note_hz(-17) * t) * 0.18)

pad = np.zeros(N)
for idx, chord in enumerate(PROGRESSION):
    start = int(idx * CHORD_LEN * SR)
    end = int((idx + 1) * CHORD_LEN * SR)
    if start >= N:
        break
    end = min(end, N)
    seg_t = t[start:end] - t[start]
    # 和弦色彩音：淡入淡出只作用在这层，且保留 45% 底量避免塌陷
    env = 0.45 + 0.55 * np.minimum(seg_t / 0.8, 1.0) * np.minimum((CHORD_LEN - seg_t) / 0.8, 1.0)
    seg = np.zeros(end - start)
    for j, semi in enumerate(chord):
        hz = note_hz(semi)  # 中音区和弦音
        seg += np.sin(2 * np.pi * hz * seg_t) * (0.32 / (j + 1))
        seg += np.sin(2 * np.pi * hz * 1.004 * seg_t) * (0.14 / (j + 1))
    seg *= env
    pad[start:end] += seg
pad += drone

# ---- 2) 琶音：每 0.25s 一个音，跟随当前和弦 ----
ARP_STEP = 0.25
arp = np.zeros(N)
arp_pattern = [0, 1, 2, 1]  # 在和弦音里循环
step_i = 0
for start_t in np.arange(4.0, 34.0, ARP_STEP):
    s = int(start_t * SR)
    e = min(s + int(0.22 * SR), N)
    if s >= N:
        break
    chord_idx = int(start_t / CHORD_LEN) % len(PROGRESSION)
    chord = PROGRESSION[chord_idx]
    semi = chord[arp_pattern[step_i % len(arp_pattern)]] + 12
    hz = note_hz(semi)
    seg_t = np.arange(e - s) / SR
    # 短促衰减包络（拨弦感）
    env = np.exp(-seg_t * 14)
    # 方波谐波 + 正弦，明亮一点
    tone = np.sin(2 * np.pi * hz * seg_t) + 0.35 * np.sin(2 * np.pi * hz * 2 * seg_t)
    arp[s:e] += tone * env * 0.16
    step_i += 1

# ---- 3) 鼓点：kick（低频）+ hat（噪声），每 2 拍 ----
beat = 0.5  # 120 BPM
kick = np.zeros(N)
hat = np.zeros(N)
rng = np.random.default_rng(42)
b = 0
for start_t in np.arange(4.0, 34.0, beat):
    s = int(start_t * SR)
    if s >= N:
        break
    if b % 4 == 0:  # 每小节第一拍 kick
        e = min(s + int(0.18 * SR), N)
        seg_t = np.arange(e - s) / SR
        # 频率下滑的正弦 = kick
        freq = 110 * np.exp(-seg_t * 25) + 45
        kick[s:e] += np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-seg_t * 18) * 0.5
    if b % 2 == 1:  # 反拍 hat
        e = min(s + int(0.05 * SR), N)
        seg_t = np.arange(e - s) / SR
        noise = rng.normal(0, 1, e - s)
        hat[s:e] += noise * np.exp(-seg_t * 60) * 0.06
    b += 1

# ---- 4) 混合 ----
mix = pad * 0.55 + arp + kick + hat

# ---- 5) 全局包络：片头 1.5s 渐入，片尾 3s 渐出 ----
fade_in = int(1.5 * SR)
fade_out = int(3.5 * SR)
env = np.ones(N)
env[:fade_in] = np.linspace(0, 1, fade_in)
env[-fade_out:] = np.linspace(1, 0, fade_out)
mix *= env

# 归一化到安全电平
peak = np.max(np.abs(mix))
if peak > 0:
    mix = mix / peak * 0.7

# 写 WAV（16-bit PCM）
out = os.path.join(os.path.dirname(__file__), '..', 'public', 'bgm.wav')
out = os.path.abspath(out)
os.makedirs(os.path.dirname(out), exist_ok=True)
pcm = (mix * 32767).astype(np.int16)
with wave.open(out, 'w') as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())

print(f"BGM written: {out}  ({DUR}s, {SR}Hz)")
