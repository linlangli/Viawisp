# 发布流程

1. 同步 `package.json` 和 `package-lock.json` 的版本号，更新[更新记录](../CHANGELOG.md)，准备 GitHub Release 正文。
2. 运行 `npm ci --ignore-scripts`、`npm test` 和 `npm pack --dry-run`。从实际生成的 tarball 在空目录安装，核对 `viawisp --version`，并确认目标提交的 GitHub Actions 通过。
3. 发布前在 npm 的 `viawisp` 包设置中核对 Trusted Publishing。CLI 可运行 `npm trust list viawisp --json` 查看，按 npm 提示完成身份验证。发布权限应允许 `npm publish`。

   | npm 设置 | 值 |
   | --- | --- |
   | Organization or user | `linlangli` |
   | Repository | `Viawisp` |
   | Workflow filename | `publish.yml` |
   | Environment | `npm-production` |

4. 正式发布时将匹配版本的 `v` 标签推送到目标提交。标签推送会触发发布工作流，正式标签发到 `latest`，预发布标签发到 `next`。
5. 确认发布工作流成功、`npm view viawisp dist-tags` 返回预期结果后，再用[发布说明](release-0.1.0.md)填写 GitHub Release。

[npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
