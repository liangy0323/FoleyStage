import type { RgbColor, RibbonLayer, SilkWaveMode } from '@/types';

export type { SilkWaveMode } from '@/types';

const RIBBON_LAYERS: readonly RibbonLayer[] = [
  {
    freq1: 2.1,
    freq2: 4.3,
    speed1: 1.05,
    speed2: -0.72,
    phase1: 0.2,
    phase2: 1.4,
    ampScale: 1.0,
    thicknessScale: 0.42,
    bandIndex: 0,
    fillAlpha: 0.19,
    ridgeAlpha: 0.58,
    paletteShift: 0,
  },
  {
    freq1: 2.7,
    freq2: 5.1,
    speed1: -0.92,
    speed2: 1.18,
    phase1: 2.1,
    phase2: 0.6,
    ampScale: 0.92,
    thicknessScale: 0.36,
    bandIndex: 1,
    fillAlpha: 0.17,
    ridgeAlpha: 0.52,
    paletteShift: 1,
  },
  {
    freq1: 3.3,
    freq2: 6.2,
    speed1: 1.32,
    speed2: 0.85,
    phase1: 4.0,
    phase2: 2.9,
    ampScale: 0.78,
    thicknessScale: 0.28,
    bandIndex: 2,
    fillAlpha: 0.15,
    ridgeAlpha: 0.46,
    paletteShift: 2,
  },
  {
    freq1: 1.7,
    freq2: 3.6,
    speed1: -0.68,
    speed2: -1.1,
    phase1: 1.1,
    phase2: 4.7,
    ampScale: 0.86,
    thicknessScale: 0.48,
    bandIndex: 0,
    fillAlpha: 0.13,
    ridgeAlpha: 0.28,
    paletteShift: 1,
  },
  {
    freq1: 3.9,
    freq2: 7.1,
    speed1: 1.48,
    speed2: -1.24,
    phase1: 3.3,
    phase2: 5.2,
    ampScale: 0.64,
    thicknessScale: 0.2,
    bandIndex: 2,
    fillAlpha: 0.11,
    ridgeAlpha: 0.42,
    paletteShift: 0,
  },
  {
    freq1: 2.4,
    freq2: 4.9,
    speed1: 0.82,
    speed2: 1.35,
    phase1: 5.1,
    phase2: 1.8,
    ampScale: 0.72,
    thicknessScale: 0.3,
    bandIndex: 1,
    fillAlpha: 0.12,
    ridgeAlpha: 0.3,
    paletteShift: 2,
  },
];

const parseCssColor = (raw: string, fallback: RgbColor): RgbColor => {
  const value = raw.trim();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
      };
    }
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/i.exec(value);
  if (rgbMatch) {
    return {
      r: Number(rgbMatch[1]),
      g: Number(rgbMatch[2]),
      b: Number(rgbMatch[3]),
    };
  }
  return fallback;
};

const rgba = (color: RgbColor, alpha: number): string =>
  `rgba(${color.r}, ${color.g}, ${color.b}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;

/**
 * 基于 Canvas 2D 的多层丝绸波带实时声纹渲染器（纯 TS，不依赖 Vue 响应式）。
 * 配色实时读取主题 CSS 变量（幕声青、雾蓝、柔紫），两端以平滑窗函数渐隐收束。
 */
export class SilkWaveRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private resizeObserver: ResizeObserver | null = null;
  private frameId: number | null = null;
  private width = 0;
  private height = 0;
  private dpr = 1;

  private mode: SilkWaveMode = 'idle';
  private time = 0;
  private lastTimestamp = 0;
  private targetEnergy = 0.18;
  private smoothEnergy = 0.18;
  private targetBands: [number, number, number] = [0.2, 0.18, 0.16];
  private smoothBands: [number, number, number] = [0.2, 0.18, 0.16];
  private isReducedMotion = false;
  private isDisposed = false;

  private palette: [RgbColor, RgbColor, RgbColor] = [
    { r: 45, g: 212, b: 191 },
    { r: 131, g: 186, b: 255 },
    { r: 181, g: 154, b: 246 },
  ];

  private readonly handleVisibilityChange = (): void => {
    if (document.hidden) {
      this.stopLoop();
    } else if (!this.isDisposed && !this.isReducedMotion) {
      this.lastTimestamp = 0;
      this.startLoop();
    }
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.isReducedMotion =
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

    this.readThemePalette();
    this.syncSize();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncSize();
        if (this.isReducedMotion) this.renderFrame(0);
      });
      this.resizeObserver.observe(this.canvas);
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }

    if (this.isReducedMotion) {
      this.renderFrame(0);
    } else {
      this.startLoop();
    }
  }

  /**
   * 切换波带运行模式，平滑过渡到对应呼吸幅度
   */
  setMode(mode: SilkWaveMode): void {
    this.mode = mode;
    if (mode === 'idle') {
      this.targetEnergy = 0.18;
      this.targetBands = [0.2, 0.18, 0.15];
    } else if (mode === 'ready') {
      this.targetEnergy = 0.24;
      this.targetBands = [0.26, 0.24, 0.2];
    } else if (mode === 'silent') {
      this.targetEnergy = 0.04;
      this.targetBands = [0.04, 0.03, 0.03];
    }
    if (this.isReducedMotion) {
      this.smoothEnergy = this.targetEnergy;
      this.renderFrame(0);
    }
  }

  /**
   * 注入麦克风实时采集的归一化 RMS 与低/中/高频段能量 [0, 1]
   */
  pushEnergy(rms: number, bands: [number, number, number]): void {
    if (this.mode !== 'recording') return;
    const perceptual = Math.min(1, Math.pow(Math.max(0, rms) * 3.8, 0.72));
    this.targetEnergy = 0.08 + perceptual * 0.92;
    this.targetBands = [
      Math.min(1, 0.1 + bands[0] * 1.15),
      Math.min(1, 0.1 + bands[1] * 1.25),
      Math.min(1, 0.08 + bands[2] * 1.35),
    ];
  }

  /**
   * 销毁渲染器并清理动画帧与监听
   */
  dispose(): void {
    this.isDisposed = true;
    this.stopLoop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private readThemePalette(): void {
    if (typeof window === 'undefined') return;
    const style = window.getComputedStyle(this.canvas);
    this.palette = [
      parseCssColor(style.getPropertyValue('--color-primary'), this.palette[0]),
      parseCssColor(style.getPropertyValue('--wave-sfx'), this.palette[1]),
      parseCssColor(style.getPropertyValue('--wave-bgm'), this.palette[2]),
    ];
  }

  private syncSize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;

    if (width === this.width && height === this.height && dpr === this.dpr) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
  }

  private startLoop(): void {
    if (this.frameId !== null || typeof requestAnimationFrame === 'undefined') return;
    const step = (timestamp: number): void => {
      if (this.isDisposed) return;
      const dt = this.lastTimestamp ? Math.min(0.05, (timestamp - this.lastTimestamp) / 1000) : 0.016;
      this.lastTimestamp = timestamp;
      this.renderFrame(dt);
      this.frameId = requestAnimationFrame(step);
    };
    this.frameId = requestAnimationFrame(step);
  }

  private stopLoop(): void {
    if (this.frameId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.frameId);
    }
    this.frameId = null;
  }

  private updateSimulationEnergy(): void {
    if (this.mode !== 'simulating') return;
    const phrase = Math.max(0, Math.sin(this.time * 1.75) * 0.5 + 0.5);
    const syllable = Math.max(0, Math.sin(this.time * 6.4 + 0.7) * 0.45 + 0.55);
    const accent = Math.max(0, Math.sin(this.time * 3.1 + 2.2) * 0.4 + 0.6);
    const energy = 0.22 + phrase * syllable * 0.68;
    this.targetEnergy = energy;
    this.targetBands = [
      Math.min(1, 0.2 + energy * 0.75),
      Math.min(1, 0.18 + energy * accent * 0.9),
      Math.min(1, 0.14 + syllable * 0.7),
    ];
  }

  private renderFrame(dt: number): void {
    const ctx = this.ctx;
    if (!ctx || this.width <= 1 || this.height <= 1) return;

    this.updateSimulationEnergy();

    const speedFactor = this.mode === 'recording' || this.mode === 'simulating' ? 1.0 + this.smoothEnergy * 0.75 : 0.58;
    this.time += dt * speedFactor;

    const attack = this.targetEnergy > this.smoothEnergy ? 0.24 : 0.09;
    this.smoothEnergy += (this.targetEnergy - this.smoothEnergy) * attack;
    for (let i = 0; i < 3; i += 1) {
      const bandAttack = this.targetBands[i] > this.smoothBands[i] ? 0.22 : 0.1;
      this.smoothBands[i] += (this.targetBands[i] - this.smoothBands[i]) * bandAttack;
    }

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.globalCompositeOperation = 'lighter';

    const centerY = this.height * 0.5;
    const maxAmplitude = this.height * 0.4;
    const samples = Math.max(72, Math.min(150, Math.round(this.width / 5)));

    const axisGrad = ctx.createLinearGradient(0, 0, this.width, 0);
    axisGrad.addColorStop(0, rgba(this.palette[0], 0));
    axisGrad.addColorStop(0.25, rgba(this.palette[0], 0.16));
    axisGrad.addColorStop(0.5, rgba(this.palette[1], 0.22));
    axisGrad.addColorStop(0.75, rgba(this.palette[2], 0.16));
    axisGrad.addColorStop(1, rgba(this.palette[2], 0));
    ctx.beginPath();
    ctx.moveTo(0, centerY);
    ctx.lineTo(this.width, centerY);
    ctx.strokeStyle = axisGrad;
    ctx.lineWidth = 1;
    ctx.stroke();

    for (const layer of RIBBON_LAYERS) {
      const c0 = this.palette[layer.paletteShift % 3];
      const c1 = this.palette[(layer.paletteShift + 1) % 3];
      const c2 = this.palette[(layer.paletteShift + 2) % 3];

      const bandEnergy = this.smoothBands[layer.bandIndex];
      const effectiveAmp = maxAmplitude * layer.ampScale * (0.14 + this.smoothEnergy * 0.54 + bandEnergy * 0.36);
      const halfSpread = effectiveAmp * layer.thicknessScale;

      const upperY = new Float32Array(samples + 1);
      const lowerY = new Float32Array(samples + 1);
      const ridgeY = new Float32Array(samples + 1);

      for (let i = 0; i <= samples; i += 1) {
        const u = i / samples;
        const envelope = Math.pow(Math.sin(Math.PI * u), 2.35);
        const waveA = Math.sin(u * Math.PI * 2 * layer.freq1 + this.time * layer.speed1 + layer.phase1);
        const waveB = Math.sin(u * Math.PI * 2 * layer.freq2 + this.time * layer.speed2 + layer.phase2);
        const displacement = (waveA * 0.68 + waveB * 0.32) * effectiveAmp * envelope;
        const spread = (0.35 + Math.abs(waveB) * 0.65) * halfSpread * envelope;

        ridgeY[i] = centerY + displacement;
        upperY[i] = ridgeY[i] - spread;
        lowerY[i] = ridgeY[i] + spread;
      }

      const fillGrad = ctx.createLinearGradient(0, 0, this.width, 0);
      const alphaBoost = 0.72 + this.smoothEnergy * 0.45;
      fillGrad.addColorStop(0, rgba(c0, 0));
      fillGrad.addColorStop(0.2, rgba(c0, layer.fillAlpha * alphaBoost));
      fillGrad.addColorStop(0.52, rgba(c1, layer.fillAlpha * 1.15 * alphaBoost));
      fillGrad.addColorStop(0.82, rgba(c2, layer.fillAlpha * alphaBoost));
      fillGrad.addColorStop(1, rgba(c2, 0));

      ctx.beginPath();
      for (let i = 0; i <= samples; i += 1) {
        const x = (i / samples) * this.width;
        if (i === 0) ctx.moveTo(x, upperY[i]);
        else ctx.lineTo(x, upperY[i]);
      }
      for (let i = samples; i >= 0; i -= 1) {
        const x = (i / samples) * this.width;
        ctx.lineTo(x, lowerY[i]);
      }
      ctx.closePath();
      ctx.fillStyle = fillGrad;
      ctx.fill();

      const strokeGrad = ctx.createLinearGradient(0, 0, this.width, 0);
      strokeGrad.addColorStop(0, rgba(c0, 0));
      strokeGrad.addColorStop(0.24, rgba(c0, layer.ridgeAlpha * alphaBoost));
      strokeGrad.addColorStop(0.55, rgba(c1, layer.ridgeAlpha * 1.1 * alphaBoost));
      strokeGrad.addColorStop(0.8, rgba(c2, layer.ridgeAlpha * alphaBoost));
      strokeGrad.addColorStop(1, rgba(c2, 0));

      ctx.beginPath();
      for (let i = 0; i <= samples; i += 1) {
        const x = (i / samples) * this.width;
        if (i === 0) ctx.moveTo(x, ridgeY[i]);
        else ctx.lineTo(x, ridgeY[i]);
      }
      ctx.strokeStyle = strokeGrad;
      ctx.lineWidth = 1.05;
      ctx.stroke();
    }

    ctx.restore();
  }
}
