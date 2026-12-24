import type { SidebarRenderer } from '@/types';
import fragmentSource from './flow.frag?raw';
import { particles, SIZE, STRIDE } from './particles';

const vertexSource = `
  attribute vec4 particle;
  attribute vec4 tint;
  uniform float phase;
  uniform float scale;
  varying vec4 color;
  varying float radius;

  void main() {
    vec2 p = particle.xy;
    float free = max(0., particle.w);
    float seed = dot(p, vec2(1.83, 2.47));
    float back = step(particle.w, -0.5);
    float wave = p.x * .028 + p.y * .012 + back * 2.7;
    float flow = p.y * .018 + back * 3.;
    p.x += 9. * (sin(phase + flow) - sin(flow));
    p.y += 6. * (sin(wave - phase * 2.) - sin(wave));
    p.y += 3. * (cos(phase + flow) - cos(flow));
    p.xy += free * vec2(3. * (sin(seed + 2.*phase) - sin(seed)), 6. * (cos(seed + 3.*phase) - cos(seed)));

    color = tint;
    color.a *= 1. - .25 * free * (1. - cos(3.*phase));
    radius = particle.z * scale * .5;
    gl_PointSize = 2. * radius + 1.;
    gl_Position = vec4(p / ${SIZE}. * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  }
`;

const attachShader = (gl: WebGLRenderingContext, program: WebGLProgram, type: number, source: string): void => {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('无法创建侧栏着色器');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const reason = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(reason || '侧栏着色器编译失败');
  }
  gl.attachShader(program, shader);
  gl.deleteShader(shader);
};

/**
 * 在指定画布上创建点阵绘制器，仅上传一次顶点。图形能力不可用时清理资源并返回空值，由调用方降级为静态图。
 */
export const createSidebarFlow = (canvas: HTMLCanvasElement): SidebarRenderer | null => {
  const gl = canvas.getContext('webgl', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'low-power',
  });
  if (!gl) return null;

  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  let isDisposed = false;
  const dispose = (): void => {
    if (isDisposed) return;
    isDisposed = true;
    gl.useProgram(null);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  };

  try {
    if (!program || !buffer) throw new Error('无法分配侧栏绘图资源');
    attachShader(gl, program, gl.VERTEX_SHADER, vertexSource);
    attachShader(gl, program, gl.FRAGMENT_SHADER, fragmentSource);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || '侧栏着色器链接失败');
    }

    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, particles, gl.STATIC_DRAW);
    const bytes = Float32Array.BYTES_PER_ELEMENT;
    for (const [index, name] of ['particle', 'tint'].entries()) {
      const location = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, 4, gl.FLOAT, false, STRIDE * bytes, index * 4 * bytes);
    }

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const phase = gl.getUniformLocation(program, 'phase');
    const scale = gl.getUniformLocation(program, 'scale');

    return {
      resize(width: number, height: number): void {
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        gl.viewport(0, 0, width, height);
        gl.uniform1f(scale, width / SIZE);
      },
      renderAt(timeSec: number): void {
        const radians = (timeSec / 36) * Math.PI * 2;
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(phase, radians);
        gl.drawArrays(gl.POINTS, 0, particles.length / STRIDE);
      },
      dispose,
    };
  } catch {
    dispose();
    return null;
  }
};
