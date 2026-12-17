# Pinia 状态管理规范

## Store 写法

统一使用 Composition 风格，并通过 `stores/index.ts` + `stores/modules/*.ts` 组织：

```ts
/**
 * 舞台工作台状态 Store
 *
 * 仅管理低频 UI 状态（播放开关、节流后的显示时间）。
 * 严禁在此存放 60fps 高频渲染变量或实时频谱数组。
 */
export const useStudioStore = defineStore('studio', () => {
  const displayTime = ref(0);
  const isPlaying = ref(false);

  return {
    displayTime,
    isPlaying,
  };
});
```

---

## FoleyStage 专属性能红线

- **严禁 60fps 高频变量进 Pinia**：逐帧时间 `currentTime`、音频 FFT 数组、粒子坐标必须保存在 `src/engine/` 的普通 JS 对象中由 `requestAnimationFrame` 直接驱动；Pinia 仅接收约 `10~15fps` 节流同步的 `displayTime` 用于刷新 UI 进度条。
- **敏感密钥不进前端持久化**：BYOK API Key 必须经主进程 `safeStorage` 加密存储，绝不写入 `localStorage` 或 Pinia 持久化插件。

---

## 使用约定

- 组件顶层调用 `useXxxStore()`，状态使用 `storeToRefs()` 解构，action 直接解构。
- Store 内部能由 TypeScript 自动推断的 `ref` / `computed` 不必冗余标注。
- 避免 Store 之间循环依赖。
