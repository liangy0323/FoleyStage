# 工作台数据与音色库

`library.ts` 聚合作品、音色、创作活动和工作台统计。音色更新与删除由 `modules/voices` 处理，作品列表由 `modules/works` 提供。`studio-counts.ts` 只统计作品和个人音色。

制作页的声音安排随场景交给配音模型。启动时不加载素材清单，客户端不提供独立素材管理。保留旧工程的文件、历史录音和回执，升级不能级联删除。通用媒体读写由 `infrastructure/storage` 负责。
