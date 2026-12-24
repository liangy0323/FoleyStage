precision mediump float;
varying vec4 color;
varying float radius;

void main() {
  // 点精灵外留半像素覆盖边缘，以预乘透明度合成到侧栏背景。
  float d = length(gl_PointCoord - .5) * (2. * radius + 1.);
  float alpha = color.a * (1. - smoothstep(radius - .5, radius + .5, d));
  gl_FragColor = vec4(color.rgb * alpha, alpha);
}
