/**
 * 通过顶点编号生成覆盖画布的三角形，用于最终合成。
 */
export const passVertex = `#version 300 es
out vec2 vUv;
void main() {
  vUv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * 声波与浮尘各自按时间求位置，共用投影和粒子绘制逻辑。
 */
export const dustVertex = `#version 300 es
precision highp float;

layout(location = 0) in vec4 home;
layout(location = 1) in vec4 seed;
uniform vec2 uCenter;
uniform vec2 uTurn;
uniform float uDustTime;
uniform vec2 uViewport;
uniform float uRadius;
uniform float uDpr;
const float uDepth = 0.6;
const float uTwinkle = 0.5;
uniform float uPointScale;
uniform float uReveal;
const float uEncode = 0.25;

uniform vec3 uRimTone;

out vec3 vColor;
out float vSize;
uint scramble(uint v) {
  v = v * 747796405u + 2891336453u;
  uint w = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  return (w >> 22u) ^ w;
}

float random(uint v) {
  return float(scramble(v)) * (1.0 / 4294967295.0);
}

void projectPoint(vec2 p, float size) {
  vec2 screen = uCenter + p * uRadius;
  gl_Position = vec4(screen / uViewport * 2.0 - 1.0, 0.0, 1.0);
  vSize = size * uDpr;
  gl_PointSize = vSize + 2.0;
}

void main() {
  uint id = uint(gl_VertexID);
  float t = uDustTime;
  if (home.w < 0.0) {
    // 不同深度的点列错相起伏。强弱随时间变化，模拟语音的短促重音和换气。
    float x = home.x;
    float depth = home.z;
    float envelope = max(0.0, 1.0 - x * x);
    float strength = 0.66 + 0.19 * sin(t * 3.1) + 0.13 * sin(t * 5.3 + x * 3.2);
    float wave = 0.43 * sin(7.4 * x - 3.5 * t + 1.48 * depth);
    wave += 0.12 * sin(14.0 * x + 2.1 * t - 1.3 * depth);
    float y = 0.04 + envelope * (0.18 * depth + wave * strength);
    float show = smoothstep(abs(x) * 0.56, abs(x) * 0.56 + 0.4, uReveal);
    float front = 0.5 + 0.5 * depth;
    vec3 tone = mix(uRimTone * vec3(0.4, 0.75, 1.26), mix(uRimTone, vec3(1.0), 0.59), front);
    vColor = tone * (0.32 + front * 0.6) * smoothstep(0.0, 0.45, envelope) * show * uEncode;
    projectPoint(vec2(x, y), (1.35 + 0.52 * front) * uPointScale);
    return;
  }
  float u = fract(t / seed.z + seed.y);
  float life = sin(3.14159265 * u);
  vec3 p = home.xyz;
  p.y += seed.w * (u - 0.5);
  float wobble = 0.002 + 0.006 * random(id * 7u + 1u);
  float w1 = 0.8 + 2.4 * random(id * 7u + 2u);
  float w2 = 0.8 + 2.4 * random(id * 7u + 4u);
  p += wobble * vec3(sin(t * w1 + seed.y * 40.0), cos(t * w2 + seed.z * 30.0), sin(t * (w1 + w2) * 0.5 + seed.w * 20.0));
  float cy = cos(uTurn.x);
  float sy = sin(uTurn.x);
  p.xz = mat2(cy, -sy, sy, cy) * p.xz;
  float cx = cos(uTurn.y);
  float sx = sin(uTurn.y);
  p.yz = mat2(cx, -sx, sx, cx) * p.yz;

  float len = length(p);
  float inside = 1.0 - smoothstep(0.955, 0.985, length(p.xy));
  if (len > 0.975) p *= 0.975 / len;

  float front = p.z * 0.5 + 0.5;
  float depthSize = mix(1.0, 0.7 + 0.6 * front, uDepth);
  float depthLight = mix(1.0, 0.35 + 0.8 * front, uDepth);
  float blink = sin(uDustTime * (2.0 + 6.0 * random(id * 7u + 5u)) + random(id * 7u + 6u) * 6.2831853);
  float twinkle = mix(1.0, smoothstep(-0.9, -0.6, blink), uTwinkle);
  float fade = smoothstep(0.04, 0.12, life);
  float order = (home.y + 1.0) * 0.5 * 0.55 + random(id * 7u + 8u) * 0.25;
  float reveal = smoothstep(order, order + 0.2, uReveal);
  float alpha = random(id * 7u + 9u) < 0.5 || home.w > 3.5 ? 1.0 : 0.6;

  float size = seed.x * uPointScale * (0.35 + 0.95 * life) * depthSize * mix(0.5, 1.0, reveal);
  projectPoint(p.xy, size);

  vec3 uTones[5] = vec3[](
    uRimTone * 0.88, uRimTone * vec3(0.7, 0.95, 1.18),
    uRimTone * vec3(0.73, 0.82, 0.63), mix(uRimTone, vec3(1.0), 0.33),
    mix(uRimTone, vec3(1.0), 0.75)
  );
  int tone = int(home.w + 0.5);
  float rimLit = smoothstep(0.8, 0.97, length(p.xy));
  vec3 color = uTones[tone] + uRimTone * rimLit * rimLit * 0.12;
  vColor = 0.68 * color * alpha * fade * twinkle * depthLight * reveal * inside * uEncode;
}`;

/**
 * 柔化每个点的像素边界，保留晶粒感。
 */
export const dustFragment = `#version 300 es
precision highp float;
in vec3 vColor;
in float vSize;
out vec4 fragColor;

void main() {
  vec2 q = (gl_PointCoord - 0.5) * (vSize + 2.0);
  vec2 c = clamp(max(0.5 * vSize, 0.5) - abs(q) + 0.5, 0.0, 1.0);
  fragColor = vec4(vColor * c.x * c.y, 0.0);
}
`;

/**
 * 先以四分之一强度累加声波和浮尘，再压缩高光，保留粒子的色彩层次。
 */
export const compositeFragment = `#version 300 es
precision highp float;
uniform sampler2D tScene;
in vec2 vUv;
out vec4 fragColor;

void main() {
  vec3 light = texture(tScene, vUv).rgb * 4.0;
  float peak = max(light.r, max(light.g, light.b));
  light += vec3(max(peak - 1.8, 0.0) * 0.25);
  vec3 over = max(light - 0.6, 0.0);
  vec3 shown = min(light, 0.6) + 0.4 * (1.0 - exp(-over / 0.4));
  fragColor = vec4(shown, max(shown.r, max(shown.g, shown.b)));
}
`;
