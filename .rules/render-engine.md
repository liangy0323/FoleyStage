# 动效渲染内核与性能铁律

本文档约束 `apps/renderer/src/engine/**` 及音视频导出管线的实现底线。

---

## 一、框架零耦合（ESLint 强拦截）

- `apps/renderer/src/engine/**` 必须保持 **100% 纯 TypeScript**，严禁引入 `vue`、`pinia`、`vue-router` 或 `electron`。
- 所有场景输入通过 `@foleystage/shared` 导出的普通对象类型传入；时间进度回传给 UI 时统一通过回调 + 节流完成。

---

## 二、确定性 `renderAt(t)` 契约

- 渲染管线唯一真入口为 `renderAt(timeSec, audioFrame, scene)`。
- 任意时间点 `t` 的渲染结果必须完全由 `(t, audioFrame, scene)` 决定：
  - 严禁依赖 `Date.now()` / `performance.now()` 决定画面内容；
  - 严禁依赖上一帧的累加状态（必须支持任意时间跳转与离线非实时步进）；
  - 随机粒子或噪声必须使用固定种子预生成。

---

## 三、Electron 丝滑性能 5 条铁律

1. **极致进程/线程隔离**：AI 导演跑在 `UtilityProcess`（`apps/main/src/agent/worker.ts`）、FFmpeg 跑独立子进程、音频离线 FFT/Beat 分析跑 Web Worker。
2. **严禁 Vue 响应式进 60fps 循环**：高频时间、频谱数据、画布状态全走普通 JS 对象 + `requestAnimationFrame`，UI 进度条按 `10~15fps` 节流同步。
3. **导出帧二进制直传 + 背压**：严禁将帧转 Base64 或经 JSON IPC 传输；统一用二进制 `ArrayBuffer` 经 `MessagePort` 结构化克隆直传（规避 Electron `MessagePortMain` transfer 列表丢包限制），并实行 `6` 帧 Credit Window 背压（1080p YUV420p 约 18.6 MiB）兼顾高吞吐与防 OOM。
4. **冷启动零白屏与懒加载**：创建窗口前固定深色外观，原生窗口和工作区统一使用 `#181818`，收到 `ready-to-show` 后显示窗口。AI 导演进程、各专家模块与大型 WebGL Shader 按需懒加载。
5. **克制 GPU 合成层开销**：严禁在 60fps WebGL 画布上方大面积叠加多层 `backdrop-filter: blur()` 与高开销阴影动画。

---

## 四、资源与特效版权红线

- 严禁直接搬运任何付费 Pro 特效或商业 Shader 源码；所有内置特效与 GLSL Shader 均应沉淀至自有纯净注册表。
- 组件卸载、画幅切换或 Shader 切换时必须正确释放 WebGL Program / Buffer / Texture 与 `AudioContext` 资源。
