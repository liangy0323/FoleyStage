# 编码完成自查清单

**每次完成一个功能模块后，从以下维度逐一检查。**

---

## 一、内存泄漏

### 事件监听

```ts
// 注册和清除必须成对出现
onMounted(() => {
  window.addEventListener('resize', handleResize);
});

onUnmounted(() => {
  window.removeEventListener('resize', handleResize);
});
```

### 定时器 / 动画帧 / Worker

- `requestAnimationFrame`、`setInterval`、`setTimeout` 必须在 `dispose()` 或 `onUnmounted` 中成对清理。
- 打开的 `MessagePort`、Web Worker、WebGL 上下文缓冲与子进程（FFmpeg / UtilityProcess）必须在关闭或取消时显式释放。

### watch / watchEffect

- 在 `<script setup>` 顶层同步注册的 `watch` 会自动清理；异步回调中创建的 `watch` 必须保存停止函数并在卸载时调用。

### 闭包引用

- 大体积帧缓冲、音频 PCM 数据或长列表不得被组件闭包长期持有，卸载或切换项目时及时释放引用。

---

## 二、容错处理

> 对应的实现模式见 `.rules/error-handling.md`。

### 异常与反馈

- [ ] 导出、文件读写或 AI 请求失败时，用户能看到明确可读的错误提示
- [ ] loading / exporting 状态在 `finally` 中重置，不会永久卡死
- [ ] 导出与 AI 对话支持中途取消，并干净回收子进程与临时文件

### 空数据 / null 防御

- [ ] 持久化读取、IPC 返回或 AI 输出为 null/undefined 时，页面与画布不会崩溃
- [ ] 可选链 `?.` 和空值合并 `??` 用于所有不确定数据路径

### 用户快速操作

- [ ] 导出与提交类按钮有防重复触发锁定
- [ ] 高频参数滑块拖动不会重复堆积昂贵重建任务
- [ ] 异步任务返回时校验是否仍属于当前上下文（版本号 / AbortController 竞态防护）

---

## 三、代码质量与性能

- [ ] 没有新增 `any` 与 `enum`
- [ ] Store 状态用 `storeToRefs` 解构，60fps 高频变量未进入 Vue 响应式 / Pinia
- [ ] `apps/renderer/src/engine/**` 无 `vue` / `pinia` / `electron` 依赖
- [ ] 画布上方未大面积叠加多层 `backdrop-filter: blur()`
- [ ] 没有遗留 `console.log` 调试代码与硬编码密钥

---

## 四、快速自查速记

完成功能后，在脑中过一遍这五个问题：

1. **关了吗？** — 打开的监听、定时器、rAF、MessagePort、子进程，都关了吗？
2. **空了吗？** — 数据为空、为 null、为 undefined 时，页面和画布还正常吗？
3. **快了吗？** — 用户连续快速操作，会不会出问题？
4. **断了吗？** — 模型接口报错、音频解码失败或导出中断时，用户能看到什么？
5. **漏了吗？** — 有没有遗留调试日志、`any`、明文密钥或越界 import？
