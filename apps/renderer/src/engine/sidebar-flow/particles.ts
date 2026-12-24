/**
 * 每个粒子占用的浮点数个数，与顶点属性步长保持一致
 */
export const STRIDE = 8;

/**
 * 点阵使用的正方形逻辑坐标边长，绘图时按视口缩放
 */
export const SIZE = 224;

const buildParticles = (): Float32Array => {
  let seed = 223;
  const random = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const jitter = (): number => random() + random() - 1;
  const points: number[] = [];

  for (let row = 0; row < 16; row++) {
    const depth = row / 15;
    for (let col = -8; col < 82; col++) {
      const x = col * 3 + 8 * Math.sin(row * 0.2 + col * 0.09) + jitter() * 0.75;
      const y = 104 + 21 * Math.cos(x * 0.029 + depth * 1.1) + depth * 29 + jitter() * 1.6;
      points.push(x, y, 0.8 + random() * 0.5, -1, 0.36, 0.57, 0.68, (0.1 + 0.25 * random()) * (1 - 0.68 * depth));
    }
  }

  for (let row = 0; row < 23; row++) {
    const depth = row / 22;
    for (let col = -10; col < 92; col++) {
      const x = col * 2.72 + 8 * Math.sin(depth * 3 + col * 0.08) + jitter() * (0.45 + 0.35 * depth);
      const angle = ((x - 58) * Math.PI) / 113;
      const y = 109 + 30 * Math.cos(angle + depth * 0.78) + 33 * depth ** 1.3;
      const rim = Math.exp(-depth * 6);
      const weight = (0.32 + random() * 0.28 + 0.18 * rim) * (1 - depth ** 2);
      points.push(
        x,
        y + jitter() * (0.7 + 1.6 * depth),
        0.95 + random() * 0.48 + 0.18 * rim,
        0.18 * depth,
        0.33 + 0.27 * rim,
        0.73 + 0.15 * rim,
        0.7 + 0.11 * rim,
        weight
      );
    }
  }

  for (let i = 0; i < 400; i++) {
    const x = 162 + 73 * jitter();
    const spread = jitter();
    const y = 108 + 30 * Math.cos(((x - 58) * Math.PI) / 113) + spread * 19;
    points.push(
      x,
      y,
      0.9 + random() * 0.9,
      0.35 + 0.65 * random(),
      0.59,
      0.88,
      0.82,
      (0.25 + random() * 0.56) * (1 - Math.abs(spread))
    );
  }
  return new Float32Array(points);
};

/**
 * 固定种子生成的共享顶点数据，调用方只能读取，不能原地修改
 */
export const particles: Float32Array = buildParticles();

/**
 * 在不支持图形加速时，将同一批顶点画到静态画布上。无法取得上下文时跳过绘制。
 */
export const drawStill = (canvas: HTMLCanvasElement): void => {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(canvas.width / SIZE, 0, 0, canvas.height / SIZE, 0, 0);
  ctx.clearRect(0, 0, SIZE, SIZE);
  for (let i = 0; i < particles.length; i += STRIDE) {
    const [x, y, diameter, , r, g, b, a] = particles.subarray(i, i + STRIDE);
    ctx.fillStyle = `rgba(${r * 255},${g * 255},${b * 255},${a})`;
    ctx.beginPath();
    ctx.arc(x, y, diameter / 2, 0, Math.PI * 2);
    ctx.fill();
  }
};
