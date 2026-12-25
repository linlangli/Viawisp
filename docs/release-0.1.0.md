# Viawisp 0.1.0

Viawisp 的首个正式版。你可以把多个机场订阅合并成一条固定的 Mihomo 订阅，让自托管服务定时检测和筛选节点，并通过 Codex 或 Claude Code 管理更新和分流。

- 手机、电脑和软路由可共用订阅链接，并在各自的网络中独立测速选路。
- 家中使用 OpenClash 时，可以让软路由常驻采集，并为指定订阅启用家庭排序。有效样本缺失时自动提供基础配置。
- 可按应用配置线路，为 Google 服务使用专用加密 DNS，或预先启用服务端应急节点。
- 更新失败时保留最近一次成功发布的配置。管理电脑可预览订阅变更或服务端升级，并在操作后查看验证结果。

## 安装

管理电脑需要 macOS 或 Linux、Node.js 20+、Ruby 2.6+，以及 Codex CLI 或 Claude Code。

```sh
npm install -g viawisp
viawisp setup
```

## 从预发布版升级

更新管理电脑上的插件并重启 Agent。按需检查并更新已有服务，核对原订阅地址和定时计划。使用 OpenClash 常驻采集的用户，可在服务端验证后单独检查采集器版本和上报。使用原链接在客户端刷新配置。

[安装与操作手册](https://github.com/linlangli/Viawisp/blob/main/docs/guide.md) · [更新记录](https://github.com/linlangli/Viawisp/blob/main/CHANGELOG.md)
