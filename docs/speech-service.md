# 千问语音服务接入说明

S4 已提供主进程服务和 `window.electronAPI.speech`。按[开发与验收计划](./development-plan.md)，S4.1、S4.2、S4.3 分别交付音色设计、克隆和独立音效。每项交付都包含正式页面、真实资源入库、回放和退出重开验证。离线测试与真实调用分别记录。

页面只提交业务输入，按[共享类型](../packages/shared/src/types/modules/speech.ts)读取结果。主进程使用设置里已保存的北京空间、密钥及代理。

## 入口

| 入口         | 调用与约束                                                                                                                                                                                                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内置声音     | `builtins()` 读取 [Plus 目录](https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list)。`sample({voiceId})` 优先读本地缓存，缺失时只下载固定的官方示例。失败提示重试，不调用合成                                                                                                                                   |
| 设计         | `kind=design`，描述 1–500 字，试镜 15–200 字。[创建](https://help.aliyun.com/zh/model-studio/voice-design-api-references)返回的预览可直接播放，缺失时单独确认试镜                                                                                                                                                            |
| 克隆         | `kind=clone`，从所选文件取得 Uint8Array、文件名、归一化选择和 1–200 字试镜词。主进程校验格式、时长、采样率、声道与大小。作者核对原声权利、单人清晰朗读和连续性。[复刻](https://help.aliyun.com/zh/model-studio/voice-clone-design-http-api)和[试镜](https://help.aliyun.com/zh/model-studio/qwen-audio-tts-http-api)分别记账 |
| 指定台词试听 | `kind=audition` 使用本地声音 ID，主进程查实际远端身份。已有样音直接回放，无须创建任务                                                                                                                                                                                                                                        |
| 独立音效     | `kind=sfx` 只发声音描述和目标秒数（1–120 的整数，写入声音描述），不发台词或原稿。[Next](https://help.aliyun.com/zh/model-studio/audio-generation-api) 返回完整音频的下载地址。实际时长以文件为准                                                                                                                             |

## 一次生成

1. 固定本轮输入快照，调用 `plan(input)`。只在作者明确要求新候选时使用第二个参数 `true`。相同干声和归一化设置复用克隆身份。改试镜词只重新合成试镜。
2. 仅当 `job.state` 为 `planned` 时显示确认。使用 `notice`、业务空间和整个操作的 `estimatedMicros`。单位为微元，空值表示无法预估。预估按[北京 Plus](https://help.aliyun.com/zh/model-studio/qwen-audio-3-1-tts-plus)和 [Next](https://help.aliyun.com/zh/model-studio/qwen-audio-3-1-tts-next)公开价格计算，未扣除额度或优惠。实际金额无账单依据时保持为空。
3. 作者明确同意后调用 `confirm({jobId: job.id, input, approveCost: true, ...})`。仅在 `needsConsent` 且作者确认原声授权后附加 `consentToUpload: true`。报价有效期五分钟，变更输入或配置要重新预检。点取消调用 `cancel(job.id)`。禁止把确认交给 Agent 或自动重试。
4. 使用返回任务 ID。克隆成功后通常返回子试镜任务，`parentId` 指向克隆记录。只有 `ready` 且 `hasAudio` 时才能通过 `sample({jobId})` 取 WAV 字节。关闭或换源后忽略旧响应并释放播放器 URL。
5. 作者明确保存时调用 `save({jobId, input, name, profile})`，音效用 `effect` 替代 `profile`。传入生成时的原始业务输入，包含克隆原声。返回全局库 ID，同一结果重复保存不会新增。直接生成并保存也要按此顺序执行。试听、保存、角色绑定与 Next 上传授权彼此独立。

独立音效可在入库前后调用 `downloadSfx({jobId, name?})`。仅接受已完成的音效任务，主进程校验本地文件并弹出系统保存框，写出原始 WAV。名称仅用于建议文件名。取消返回 `false`，写入成功返回 `true`。不会触发云端恢复、重新生成或素材入库。

独立音效确认框只显示本次目标时长、声音描述摘要与按量计费说明。百炼按实际用量计费，不能从秒数推算精确费用。[Next 非播客上限与计费](https://help.aliyun.com/zh/model-studio/qwen-audio-3-1-tts-next)。[百炼示例](https://help.aliyun.com/zh/model-studio/qwen-tts-api)中的 HTTP 签名地址仅对已知结果桶升级为 HTTPS，下载仍校验域名且不跟随重定向。

## 恢复

音效收到下载地址后优先调用 `recover(jobId)`。如果下载一直失败或结果未知，作者可以点击「重新生成」。此时预检传 `plan(input, {retryJobId})`，说明原请求可能已计费，明确确认后调用 `confirm({jobId, input, approveCost:true, retryJobId})`。主进程核对同一业务空间、相同输入和最后一次未解决的记录，新请求独立记账。原任务和回执保留。普通重生成标记、取消确认、重复点击和重启均不允许自动补发。

| 状态              | 下一步                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| sending           | 等待，禁止重复确认。进程中断后按结果未知处理                                                           |
| received          | `recover(job.id)` 只恢复已有回执。下载凭据经系统加密，下载完成后清除。过期需核查，禁止重新合成代替下载 |
| unknown           | 保留原账务状态和回执，提示作者核对百炼账单。独立音效可明确确认另发一笔，其他类型仍禁止重发         |
| failed、cancelled | 仅在作者再次操作时重新预检。克隆已完成则复用该身份                                                     |
| ready 但缺样音    | 原身份保留。按原输入再次预检，单独确认试镜                                                             |

离线回归运行 `pnpm test`。构建 shared、preload 和 main 后执行 `node apps/main/tests/smoke/agent.mjs`，验证隔离窗口和真实桥接。测试使用临时数据库与本地应答，不验证百炼账号权限、真实听感或账单。
