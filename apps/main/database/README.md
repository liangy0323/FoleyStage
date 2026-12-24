# 幕声主进程数据库

正式端使用应用内的 [schema.sql](./schema.sql)。脚本和编译后的 `dist/` 同属主进程应用目录，发行包须保留 `database/schema.sql`。运行时不读取原型仓库。可写库位于 Electron 的 `userData/foleystage.sqlite`，不会随素材工作目录迁移。窗口位置仍由原来的窗口偏好服务管理。

## 启动与退出

- 取得单实例锁后，应用就绪时调用 `initializeDatabase`。只有无应用标识、无版本、无对象的空库才执行脚本。应用标识、版本 1、业务表与初始目录同事务提交。开发期间不自动清库、迁移或补列。
- 每个连接启用外键、递归触发器、WAL 和 5 秒锁等待。关闭或重建窗口不释放连接，应用确定退出时调用 `closeDatabase`。
- 新进程将运行中步骤标为中断，暂停所属任务。已发送且无回执的音频请求进入 `unknown`，等待核账。已接收的回执保留，启动过程不调用模型或语音服务。

## 业务接入

主进程内部使用 [getDatabase 和 transaction](../src/core/database.ts)。SQL 使用预编译语句绑定值。在网络和文件操作结束后，通过 `transaction(db, () => …)` 一次提交关联变更。回调必须同步，不嵌套事务。不要把连接、SQL、文件路径或凭据暴露给页面。

[readStudioCounts](../src/core/workspace-repository.ts) 按工作台口径读取真实数量。新库有 23 条音效和 12 首背景音乐的目录记录。缺少真实资产关联时不能当作可播放文件。已移出的记录重启不补回。

运行 `pnpm --filter @foleystage/main test` 验证。数据库用例创建独立临时目录，不依赖本机已有作品或云端凭据。
