# 幕声主进程数据库

正式端使用应用内的 [schema.sql](./schema.sql)。脚本和编译后的 `dist/` 同属主进程应用目录，发行包须保留 `database/schema.sql`。运行时不读取原型仓库。可写库位于 Electron 的 `userData/foleystage.sqlite`，不会随素材工作目录迁移。窗口位置仍由原来的窗口偏好服务管理。

## 启动与退出

- 取得单实例锁后，应用就绪时调用 `initializeDatabase`。只有无应用标识、无版本、无对象的空库才执行脚本。新库按 v5 建表。已识别旧库先备份后迁移，v4 更新人声和生成任务的派发触发器。v5 为作品和音色增加配音引擎，按历史录音回填作品锁定状态。方舟凭据由设置模块独立加密保存。版本未知或缺少关键保护时拒绝打开，不自动清库。
- 每个连接启用外键、递归触发器、WAL 和 5 秒锁等待。关闭或重建窗口不释放连接，应用确定退出时调用 `closeDatabase`。
- 新进程将运行中步骤标为中断，暂停所属任务。已发送且无回执的音频请求进入 `unknown`，等待核账。已接收的回执保留，启动过程不调用模型或语音服务。

## 业务接入

主进程内部使用 [getDatabase 和 transaction](../src/core/database.ts)。SQL 使用预编译语句绑定值。在网络和文件操作结束后，通过 `transaction(db, () => …)` 一次提交关联变更。回调必须同步，不嵌套事务。不要把连接、SQL、文件路径或凭据暴露给页面。

[readStudioCounts](../src/core/workspace-repository.ts) 按工作台口径读取真实数量。启动时按 [开发素材清单](../../../resources/assets/manifest.json) 补齐 68 条音效和 12 首背景音乐，保留已移出标记。内置音频路径以 `builtin/` 开头，相对素材包解析，独立于作者工作目录。发行前按 [来源清单](../../../resources/assets/LICENSES-ASSETS.md) 核验授权，当前开发包不随发行包自动分发。

运行 `pnpm --filter @foleystage/main test` 验证。数据库用例创建独立临时目录，不依赖本机已有作品或云端凭据。
