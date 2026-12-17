# 安全与开源红线规范

## 一、开源仓库纯净红线

- 本仓库为 **100% 纯净公开开源桌面端**，严禁混入商业计费、用户账号、私有付费 API Key 或云端商业服务端代码。
- 严禁提交 `.env` 及任何真实 API Key、Token 或私钥。

---

## 二、Electron 特有安全基线

- 始终保持 `contextIsolation: true`、`nodeIntegration: false` 和 `sandbox: true`。
- `packages/preload` 仅通过 `contextBridge.exposeInMainWorld('electronAPI', ...)` 暴露最小安全 API，严禁将 `ipcRenderer`、Node `fs` / `child_process` 直接暴露给渲染进程。
- 业务 IPC 仅接受主窗口的工作台顶层页面。开发期校验 Rsbuild 的本机来源，打包后校验实际入口文件。主窗口拦截离开工作台的导航和网页发起的新窗口。
- 持久化和本地文件操作按业务能力暴露，例如 `theme.setMode`。禁止从渲染端任意指定存储键、清空应用配置或调用系统打开任意地址和路径。

---

## 三、BYOK 密钥与敏感数据处理

- 用户填写的第三方模型 API Key 必须经 Electron 主进程 `safeStorage.encryptString()` 加密存储，绝不明文落盘，也绝不写入渲染进程 `localStorage` / Pinia 持久化。
- 发起 AI 请求时仅由主进程经内部安全通道按需下发解密凭据至 `UtilityProcess` 内存，严禁在任何日志中打印完整密钥。

---

## 四、XSS 与输入校验

- 模板中优先使用 `{{ }}` 渲染纯文本，避免不必要的 `v-html`；确需渲染受控富文本时必须经过严格净化并加局部 ESLint 说明。
- AI 导演输出或外部导入的 JSON / CSV / 歌词数据必须先经过结构化边界校验后再喂给渲染引擎，防止非法参数或原型污染破坏画布。
