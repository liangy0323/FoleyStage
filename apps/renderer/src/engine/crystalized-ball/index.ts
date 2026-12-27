import { buildParticles, smooth } from './particles';
import { compositeFragment, dustFragment, dustVertex, passVertex } from './shaders';

/**
 * 在指定画布挂载水晶球，按容器尺寸重绘。小尺寸保留波形，降低浮尘密度和刷新率。
 */
export const mountCrystalizedBall = (
  canvas: HTMLCanvasElement,
  animated = true
): { setAnimated: (value: boolean) => void; dispose: () => void } => {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, powerPreference: 'low-power' });
  if (!gl) throw new Error('设备不支持 WebGL 2');
  const programs: WebGLProgram[] = [];
  const buffers: WebGLBuffer[] = [];
  const frame = gl.createFramebuffer();
  const scene = gl.createTexture();
  const release = (): void => {
    gl.useProgram(null);
    gl.deleteFramebuffer(frame);
    gl.deleteTexture(scene);
    buffers.forEach((buffer) => gl.deleteBuffer(buffer));
    programs.forEach((program) => gl.deleteProgram(program));
    if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
  };

  const link = (vertex: string, fragment: string) => {
    const program = gl.createProgram();
    if (!program) throw new Error('无法创建水晶球动画');
    programs.push(program);
    const attach = (type: number, source: string): void => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('无法创建着色器');
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    };
    attach(gl.VERTEX_SHADER, vertex);
    attach(gl.FRAGMENT_SHADER, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(program) || '水晶球动画编译失败');
    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(program, i)?.name;
      if (name) uniforms[name.replace(/\[0\]$/, '')] = gl.getUniformLocation(program, name);
    }
    return { program, uniforms };
  };

  try {
    if (!frame || !scene) throw new Error('无法创建水晶球动画缓冲区');
    const dust = link(dustVertex, dustFragment);
    const composite = link(passVertex, compositeFragment);
    const compact = canvas.clientWidth <= 64;
    const particles = buildParticles(compact);
    [particles.home, particles.seed].forEach((values, index) => {
      const buffer = gl.createBuffer();
      if (!buffer) throw new Error('无法创建粒子缓冲区');
      buffers.push(buffer);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, 4, gl.FLOAT, false, 0, 0);
    });
    gl.bindTexture(gl.TEXTURE_2D, scene);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const d = dust.uniforms;
    const color = getComputedStyle(canvas)
      .color.match(/\d+/g)
      ?.slice(0, 3)
      .map((channel) => Number(channel) / 255);
    if (!color || color.length !== 3) throw new Error('无法读取水晶球动画主题色');
    gl.useProgram(dust.program);
    gl.uniform3fv(d.uRimTone, color);
    gl.clearColor(0, 0, 0, 0);
    gl.blendFunc(gl.ONE, gl.ONE);

    const resize = (): void => {
      const width = Math.max(1, canvas.clientWidth);
      const height = Math.max(1, canvas.clientHeight);
      const dpr = compact ? 2 : Math.min(2, Math.max(window.devicePixelRatio, 1.5));
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.bindTexture(gl.TEXTURE_2D, scene);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, canvas.width, canvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, scene, 0);
      const radius = Math.min(width, height) * 0.44;
      gl.useProgram(dust.program);
      gl.uniform2f(d.uCenter, width / 2, height / 2);
      gl.uniform1f(d.uRadius, radius);
      gl.uniform1f(d.uDpr, dpr);
      gl.uniform2f(d.uViewport, width, height);
      gl.uniform1f(d.uPointScale, Math.min(1, radius / 145));
    };

    // 每帧从透明底开始叠加声波和浮尘，让粒子分布自然形成球体轮廓。
    const renderAt = (timeSec: number): void => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.useProgram(dust.program);
      gl.uniform1f(d.uDustTime, timeSec);
      gl.uniform1f(d.uReveal, smooth(0, 1.1, timeSec));
      gl.uniform2f(d.uTurn, 0.26 * Math.sin(timeSec * 0.43), 0.12 * Math.sin(timeSec * 0.37 + 1.3));
      gl.enable(gl.BLEND);
      gl.drawArrays(gl.POINTS, 0, particles.count);
      gl.disable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(composite.program);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0;
    // 从前台收起时球体已完整出现，避免在小按钮里重新从零聚拢。
    let elapsed = compact ? 3 : 0;
    const frameTime = 1000 / (compact ? 20 : 30);
    let previous = 0;
    const tick = (now: number): void => {
      if (now - previous >= frameTime - 1) {
        elapsed += Math.min(100, now - previous) / 1000;
        previous = now;
        renderAt(elapsed);
      }
      raf = requestAnimationFrame(tick);
    };
    const sync = (): void => {
      cancelAnimationFrame(raf);
      if (document.hidden || !canvas.clientWidth || !canvas.clientHeight) return;
      resize();
      previous = performance.now();
      if (motion.matches || !animated) {
        renderAt(Math.max(1.1, elapsed || 3));
      } else {
        raf = requestAnimationFrame(tick);
      }
    };
    const observer = new ResizeObserver(sync);
    observer.observe(canvas);
    motion.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);

    return {
      setAnimated(value: boolean) {
        animated = value;
        sync();
      },
      dispose() {
        cancelAnimationFrame(raf);
        observer.disconnect();
        motion.removeEventListener('change', sync);
        document.removeEventListener('visibilitychange', sync);
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
};
