// 改编自 Vue Bits Crystalized Ball，固定粒子分布，帧间只更新着色器参数。
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
/**
 * 让粒子在指定区间平滑出现，避免边界跳变。
 */
export const smooth = (edge0: number, edge1: number, value: number): number => {
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};

const seeded = (start: number) => {
  let state = start >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * 在同一批顶点中先排布声波采样点，再填充球内浮尘。
 * 声波的第四个分量为负值，普通粒子用它存储色阶索引。
 */
export const buildParticles = (compact = false): { home: Float32Array; seed: Float32Array; count: number } => {
  const random = seeded(1337);
  const rows = compact ? 9 : 19;
  const columns = compact ? 54 : 115;
  const count = rows * columns + (compact ? 1400 : 6500);
  const home = new Float32Array(count * 4);
  const seed = new Float32Array(count * 4);
  let k = 0;
  for (let row = 0; row < rows; row++) {
    const depth = (row / (rows - 1)) * 2 - 1;
    for (let column = 0; column < columns; column++) {
      const x = (column / (columns - 1)) * 2 - 1;
      home.set([x * 0.965, 0, depth, -1], k * 4);
      k++;
    }
  }
  let guard = 0;
  while (k < count && guard < count * 80) {
    guard++;
    let x: number;
    let y: number;
    let tone: number;
    if (random() < 0.18) {
      const angle = random() * Math.PI * 2;
      const radius = 0.87 + Math.sqrt(random()) * 0.105;
      x = Math.cos(angle) * radius;
      y = Math.sin(angle) * radius;
      if (random() > smooth(-0.6, 0.3, -y)) continue;
      const q = random();
      tone = q < 0.5 ? 3 : q < 0.8 ? 2 : 1;
    } else {
      x = random() * 2 - 1;
      y = random() * 2 - 1;
      const radius = Math.hypot(x, y);
      if (radius > 0.975) continue;
      const bowl = Math.pow(smooth(-0.25, 0.85, -y), 1.3);
      const band = smooth(0.66, 0.96, radius) * smooth(-0.7, 0.3, -y);
      const weight = Math.max(bowl, band * 0.9);
      if (random() > 0.085 + 0.915 * weight) continue;
      if (weight < 0.12) tone = 4;
      else {
        const q = random();
        tone = q < 0.32 ? 0 : q < 0.52 ? 1 : q < 0.8 ? 2 : 3;
      }
    }
    const chord = Math.sqrt(Math.max(0, 0.95 - x * x - y * y));
    home[k * 4] = x;
    home[k * 4 + 1] = y;
    home[k * 4 + 2] = (random() * 2 - 1) * chord;
    home[k * 4 + 3] = tone;
    seed[k * 4] = tone === 4 ? 1.8 : random() < 0.22 ? 2.1 : 1.3;
    seed[k * 4 + 1] = random();
    seed[k * 4 + 2] = 1.9 + random() * 2.6;
    seed[k * 4 + 3] = 0.22 + random() * 0.46;
    k++;
  }
  return { home, seed, count: k };
};
