const BAR_COUNT = 28;

/**
 * 为每个播放器单独分配频谱缓存。由外部提供真实频谱或回放秒数，
 * 渲染函数不读写界面状态。
 */
export const createSpectrumRenderer = (
  canvas: HTMLCanvasElement,
  readFrequencyData: (target: Uint8Array<ArrayBuffer>) => boolean
): ((timeSec: number) => void) => {
  const realFreqBuffer = new Uint8Array(new ArrayBuffer(32));

  const color = getComputedStyle(canvas).getPropertyValue('--color-primary').trim() || '#2dd4bf';
  return (timeSec: number): void => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetWidth = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const targetHeight = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const hasRealAudio = readFrequencyData(realFreqBuffer);
    const phase = timeSec * 4.2;
    const speechEnvelope = 0.55 + 0.45 * Math.sin(phase * 0.7) * Math.cos(phase * 0.31);
    ctx.fillStyle = color;

    const gap = 3 * dpr;
    const barWidth = Math.max(2 * dpr, (canvas.width - gap * (BAR_COUNT - 1)) / BAR_COUNT);
    const radius = Math.min(barWidth / 2, 2.5 * dpr);

    for (let i = 0; i < BAR_COUNT; i += 1) {
      let level: number;
      if (hasRealAudio) {
        const bin = Math.min(realFreqBuffer.length - 1, Math.floor((i / BAR_COUNT) * realFreqBuffer.length));
        level = realFreqBuffer[bin] / 255;
      } else {
        const centerWeight = 1 - Math.abs((i / (BAR_COUNT - 1)) * 2 - 1) * 0.45;
        const harmonic =
          0.42 + 0.32 * Math.sin(phase * 1.4 + i * 0.55) + 0.26 * Math.cos(phase * 2.15 - i * 0.92) * speechEnvelope;
        level = Math.min(0.95, Math.max(0.08, harmonic * centerWeight));
      }

      if (level > 0.015) {
        const h = Math.max(2 * dpr, level * canvas.height * 0.86);
        const x = i * (barWidth + gap);
        const y = canvas.height - h;
        ctx.globalAlpha = 0.14 + level * 0.34;
        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, h, [radius, radius, 0, 0]);
        ctx.fill();
      }
    }

    ctx.globalAlpha = 1;
  };
};
