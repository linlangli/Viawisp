---
name: mihomo-pilot
description: 通过 mihomo-pilot CLI 配置机场来源、策略组、域名规则及订阅发布。适用于新建、迁移、更新、预演和回滚 Mihomo 固定订阅链接。
---

# Mihomo Pilot

先用 `mihomo-pilot subscription list --json` 确认目标订阅 ID。列表不带令牌。用 `mihomo-pilot doctor` 判断 v2 管理 API 是否可用。v1 兼容模式只支持现有订阅的查看、导出和本地更新。遇到权限错误不要切换到另一台服务器。

## 管理配置

用 `source list` 查看来源 ID，使用 `source apply --file FILE` 提交包含 id、name、url 的私有 YAML。URL 须为 HTTPS。命令均以 `mihomo-pilot` 开头。管理密钥由客户端读取。避免把密钥或含凭据的地址放在命令行和日志里。

对现有策略先用 `profile get PROFILE_ID` 读取完整 JSON。保留无关字段，包括 rule_providers、overrides、groups 和 sources。apply 整体替换配置，JSON 同样可作为 YAML 读取。新配置可从以下例子开始，来源 ID 用实际值替换。

```yaml
id: personal
name: 个人
sources: [nice]
exclude_keywords: [剩余流量, 套餐到期, 距离下次重置]
interval_hours: 0
ranking:
  countries: [JP]
  min_purity: 60
  max_delay: 3000
  weights: {purity: 60, connectivity: 30, latency: 10}
```

- 未提供 groups 时沿用默认分组。自定义时提供完整列表，每组包含 name、type、source。type 可选 select、fallback、url-test。source 可选 all、ai、none、keyword 搭配 keyword 字段或 selected 搭配 members 数组。include 引用其他组或 DIRECT、REJECT。domains 绑定域名后缀。roles 中 proxy、ai、final 分别决定默认规则去向，遗漏的角色会走 REJECT。
- ranking 是优先级，允许降级。整份订阅的硬过滤用 allowed_countries 和 minimum_purity。权重为总和 100 的三个整数。默认仅探测名称符合日本条件的 JP 候选。
- `profile validate --file FILE` 检查输入，`profile apply --file FILE` 保存，`profile preview ID --wait` 跑真实检测但不更新下载内容。定时任务会使用已保存的配置，独立试验使用新 ID 和 interval_hours 为 0。
- 对旧配置先用 `profile migrate default --dry-run` 仅检查本地。去掉预演参数会上传包含凭据的来源及策略，不会自动绑定、发布。只在用户已授权目标服务器和迁移时执行。

## 发布

保留已有链接时使用原订阅 ID。确认目标配置后才用 `subscription bind ID --profile PROFILE_ID` 接管 v1 更新，随后 `subscription update ID --wait`。已有绑定且配置正确时直接更新。仅为新的独立链接执行 `subscription create --profile PROFILE_ID --name NAME --wait`。

异步返回 job 字段，用 `job status JOB_ID` 检查。失败时说明错误和上次成功版本是否可用。网络超时后先检查原任务。创建或更新的同一重试可复用同一个 PILOT_REQUEST_ID。仅在需要交付地址时使用 `subscription url ID`。导出调用 `subscription export ID -o FILE.yaml`，路径必须尚不存在。

查看历史用 `history list ID`，已获授权时用 `rollback ID --version N` 恢复发布内容。回滚不修改策略或定时计划。所有设备需要刷新订阅后才会取得新内容。
