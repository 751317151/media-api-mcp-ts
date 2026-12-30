# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增

- 控制台配置支持 WebDAV 同步：`GET/POST /api/webdav`、`webdav status|push|pull [--force]` 命令，以及配置页的上传/拉取按钮。仅从环境变量读取地址与凭据，使用 ETag 与 `If-Match` / `If-None-Match` 防止覆盖其他设备的修改；冲突时返回 `webdav_conflict` 并允许确认后强制上传。
- 项目素材库支持服务端筛选、排序与分页（`GET /api/files` 的 `query`、`kind`、`tag`、`sort`、`offset`、`limit` 参数），前端提供「加载更多」。
- 素材库支持勾选多项后批量应用或清除标签（`POST /api/tags/batch`，单次最多 100 项）。
- 用量页面新增按接口的预算进度条与最近 7 个 UTC 自然日的用量柱状图；`media_usage` 返回 `daily` 数组。
- 配置表单页支持直接恢复上一份 `.bak` 备份，并展示备份时间与大小。
- 轻量活动状态接口 `GET /api/activity`，自动刷新时不再重复解析配置或发现模型。

### 改进

- 统一确认弹窗：打开后默认聚焦“取消”，支持点击遮罩关闭、`aria-describedby` 与危险操作样式。
- 配置写入统一使用锁、暂存、修订号校验与发布流程，减少并发保存和中断时的半写状态。
- 补充 WebDAV、保护模块平台分支、CLI 命令、表单校验等测试；CI 在 Windows、Linux、macOS 均运行 UI 回归。
- 补充 MIT 许可证与项目元数据。

## [0.2.0]

### 新增

- MCP stdio 网关与本地 HTTP 控制台，支持图片、视频、语音、音效和音乐生成。
- 长请求断线查询、请求去重、恢复回执、预算上限与费用预估。
- 素材来源追溯、本地标签、图片/音频预览（含 HTTP Range 206）与项目素材库。
- 界面中英文切换与深色主题。
