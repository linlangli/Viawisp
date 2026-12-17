# mihomo-pilot

通过固定链接分发 Mihomo 配置。日常操作使用极简菜单，Agent 通过本地 MCP 或非交互 CLI 管理来源和策略。原有本地生成、同步和发布命令仍然可用。

## 日常使用

运行 `mihomo-pilot` 后选择更新订阅、查看订阅地址或导出订阅文件。查看支持复制和二维码，导出下载服务器已发布的 YAML，不会重新测速或覆盖已有文件。设备刷新原链接后取得最新版本。默认连接 `https://mihomo.offerpilot.life`。首次运行安装向导输入密钥，之后自动从 macOS 钥匙串读取。

- v1 服务仍可使用。仅有 v1 的服务器使用 `mihomo-pilot auth login admin` 接入，菜单会进入 v1 兼容模式，只更新能通过本地绑定或发布标识确定来源的订阅。更新由本机执行。
- v2 服务部署后，先由管理员迁移并绑定旧链接。更新由服务器执行，退出终端不取消已提交的任务。未绑定的旧链接仍由原本机发布者使用管理权限通过 v1 更新，管理员可在验证后逐条切换。
- Agent 命令默认输出 JSON。参阅 [Agent 操作指南](skills/mihomo-pilot/SKILL.md) 与 [服务器迁移步骤](server/README.md)。订阅 ID、配置 ID 和下载令牌用途不同，请勿将下载令牌作为管理参数。

```sh
mihomo-pilot subscription list --json
mihomo-pilot profile migrate default --dry-run
mihomo-pilot subscription update ID --wait
mihomo-pilot subscription export ID -o ~/Downloads/personal.yaml
```

## 一键安装

需要 macOS、Node.js 20+、npm、Ruby 2.6+ 和可写的 npm 全局目录。先安装希望接入的 Codex CLI 或 Claude Code。仅用日常菜单时无需安装 Agent。本地检测另需系统 curl 和 Mihomo 内核。

**当前源码**。在仓库根目录运行以下命令。脚本安装锁定的依赖，将 CLI 链接到项目并启动向导。请保留源码目录。

```sh
bash install.sh
```

**npm 发行版**。从 0.1.0-beta.6 起，新用户可运行 `npx mihomo-pilot@next setup` 安装预发布版。向导会将临时包安装到 npm 全局目录，避免 MCP 随 npx 缓存清除而失效。已有当前版 CLI 时直接运行 `mihomo-pilot setup`。单独执行 npm install 不会更改 Agent 配置。

1. 确认终端显示的服务器。首次默认使用 `https://mihomo.offerpilot.life`，之后沿用当前地址。自建服务可运行 `mihomo-pilot setup --server https://sub.example.com`，源码安装也支持相同参数。
2. 升级安装会先验证旧配置并迁移到钥匙串。已有密钥可回车沿用，输入 1 更换，输入 0 取消向导。首次接入时，在本机终端粘贴管理员私下提供的一把 API 密钥。输入隐藏，留空取消。向导通过只读接口验证并识别权限，成功后存入钥匙串。不要把密钥发到聊天、放进命令行或写入 MCP 配置。
3. 操作密钥只配置普通用户菜单。管理密钥启用管理员菜单权限，并检查本机的 Codex 和 Claude Code。已接入当前安装的 MCP 和 Skill 会提示并跳过。只列出尚需接入或补装的 Agent，全部就绪时直接结束。输入 `codex`、`claude` 或用逗号分隔，回车选择全部，0 跳过。向导安装所选 [Skill](skills/mihomo-pilot/SKILL.md) 并注册用户级 stdio MCP。已有其他来源的同名配置会保留。
4. 新开 Agent 会话，试试“检查 Mihomo Pilot 服务并列出订阅，不显示下载链接”。日常使用只需运行 `mihomo-pilot`。

| 密钥 | 适用对象 | 权限 |
|---|---|---|
| 操作密钥 | 普通用户 | 查看本实例所有订阅、导出、更新已绑定订阅 |
| 管理密钥 | 管理员与可信 Agent | 日常操作、来源与策略管理、创建订阅、绑定和版本回滚 |

选择普通用户模式不会自动撤销这台 Mac 已有的管理权限。把设备交给其他人之前，请移除 Agent 集成并退出管理员角色。v1 只有管理密钥，向导会保留 v1 兼容菜单，升级到 v2 后再配置 Agent。

## 密钥、更新与卸载

- `mihomo-pilot auth status` 只显示当前服务器、角色是否已配置、迁移状态和 v1 标记。管理员可用 `mihomo-pilot doctor` 检查在线服务。
- 密钥到期或收到 401 时，重新运行 `mihomo-pilot setup` 输入新密钥。客户端不会从服务器或 GitHub 读取密钥，也不会自动重放失败的请求。只更新单个角色可用 `mihomo-pilot auth login operator` 或 `mihomo-pilot auth login admin`。
- 钥匙串按服务器、数据目录和角色隔离。旧版 `subscription-server.json` 中的 key 会在首次请求时验证并迁移，也可运行 `mihomo-pilot auth migrate`。写入并回读成功后，配置只保留地址和模式。迁移失败会保留旧文件。若旧密钥已过期，先将旧文件移到私密位置再运行向导。
- `mihomo-pilot uninstall` 移除选定 Agent 中指向本安装的 MCP 和 Skill，保留 CLI、数据和密钥。分别用 `mihomo-pilot auth logout admin`、`mihomo-pilot auth logout operator` 删除本机密钥，必要时加 `--server` 指定旧服务器。最后可执行 `npm uninstall -g mihomo-pilot`。
- 服务端使用 [GitHub production 环境 Secrets](server/README.md#github-actions-自动部署) 注入凭据。数据加密密钥只在服务端使用，不能当作客户端密钥。

## 手动接入 Agent

若向导未发现 Agent，安装对应 CLI 后可重新运行向导。仅需修复 Skill 时，使用 `mihomo-pilot skill install agents` 或 `mihomo-pilot skill install claude`。链接目录分别为 `~/.agents/skills` 和 Claude 配置目录下的 `skills`。也可手动注册 MCP。

```sh
codex mcp add mihomo-pilot -- "$(command -v mihomo-pilot)" mcp
claude mcp add --scope user --transport stdio mihomo-pilot -- "$(command -v mihomo-pilot)" mcp
```

其他 stdio 客户端的 command 设为 mihomo-pilot 的绝对路径，args 设为 `["mcp"]`。进程需要能找到 node 和 ruby。MCP 不监听端口，普通请求直接通过 HTTPS 调用 API。来源和订阅 URL 可能含凭据，只在必要时获取。敏感来源优先通过 `mihomo-pilot source apply --file FILE` 私下导入。

## 高级管理与本地同步

在终端输入 `mihomo-pilot advanced` 打开菜单。宽终端左栏显示主菜单，右栏随选择预览子菜单。按 → 进入右栏，上下选择、回车确认；← 返回左栏，Esc 退出当前菜单，首页按 q 退出。窄窗口或简易终端显示编号菜单。首次使用默认选中「添加第一个订阅」，输入名称后粘贴地址，地址输入时隐藏。保存后按回车，首页默认选中「预演并检查配置」。预演成功后可在五分钟内选择「应用这份预演配置」，直接加载刚刚校验的内容；也可以选择「重新检测并同步」。加载后均会向控制器核对策略组。以后打开菜单，默认选中「立即同步到 Mihomo 应用」。

菜单还支持修改订阅、维护代理域名、导出 YAML、查看订阅缓存及菜单和命令行共用的最近一次运行结果。「设置与诊断」可以检查控制器连接，修改或恢复菜单使用的内核、工作目录和数据目录。路径偏好保存在 `~/.config/mihomo-pilot/menu-settings.json`。已有带参数命令继续使用各自的参数和默认路径。无参数且输入或输出重定向时显示命令帮助。

## 第一次设置专用分组

以「让 chat.example.org 走自己的 AI 线路」为例：

1. 打开「管理策略组 → 新建策略组」，取名「我的 AI」。初始的 `Ai` 组默认使用日本出口与 ChatGPT 探测，也可以编辑。
2. 选择线路策略。想让第一条可用线路优先，选「故障切换」；想优先低延迟，选「自动测速」；想在客户端自己选线路，选「手动选择」。
3. 选择成员来源。「日本 Ai 候选」会在每次生成时自动更新，也可以使用所有普通可用节点、按名称关键字匹配，或先预演再从检测结果中逐个指定成员及顺序。没有可用成员的组会临时使用 REJECT，其他组照常工作。
4. 输入 `chat.example.org`，确认绑定并保存。域名规则也覆盖其子域名。多个组绑定父子域名时，更具体的域名优先。51talk 与私网规则优先于自定义组，自定义组绑定优先于通用 Ai 和普通代理域名清单。
5. 返回首页预演。查看新增和移除的节点、分组、规则以及 Ai 首选，再选择同步。如果重检得到不同配置，菜单会再次请求确认。

「管理域名分流 → 查询域名会走哪一组」可以分别查看待生成规则和工作目录中的已同步规则。需要外部规则集或 IP 才能判定的结果会标出不确定性。

在预演结果选择「查看节点结果」，可按连通性、Ai 入选状态或关键字筛选，查看单节点的探测次数、延迟、出口国家、纯净度和两家风险分。「查看最近结果与缓存」也能重新打开最近一次检测详情。

成功加载不同配置后，程序在工作目录以 0600 权限保存一份 `.offerpilot.previous.yaml`。进入「查看最近结果与缓存 → 回退到上一份配置」，确认后会再次校验、加载并核对策略组。首次同步前没有旧配置时不会生成备份。回退只替换加载的配置，订阅及分组设置仍可继续编辑。备份与导出的配置一样包含节点凭据。

## 使用多套配置

「管理配置」可以新建空白配置、复制当前配置、切换编辑对象和重命名自定义配置。原有数据作为「默认配置」继续可用。每套配置独立保存订阅来源、策略组、分流规则和基础模板。首页显示正在编辑的配置，预演和导出使用这套配置。

存在多套配置时，「立即同步到 Mihomo 应用」和「生成新订阅地址」都会先让你选择配置。选择仅用于这次操作。订阅地址与所选配置的关联保存在本机数据目录，之后更新原链接时会使用关联的配置。已有链接默认关联「默认配置」。已开启自动更新的链接按各自关联的配置刷新。配置重命名后，原链接仍能找到关联的配置。

## 同步到本机 Mihomo 应用

首页选择「立即同步到 Mihomo 应用」并选择配置。macOS 上会检测运行中的 Mihomo 内核，并检查其本地 HTTP 或 Unix socket 控制器。如果有多个可用目标，会显示选择列表；没有目标时会提示启动客户端、启用本地控制器或导出 YAML。

已配置的 ClashX Meta 仍可沿用原设置。自动识别其他客户端时，需要能读取内核进程的工作目录和配置路径。同步在其工作目录生成独立的 `mihomo-pilot.yaml` 并通过内核加载，保留源配置文件和监听设置。客户端主动重载自己的配置时，可能会切回它管理的配置。现有命令行 `sync` 继续使用显式配置的工作目录和控制器。

## 管理订阅

每台设备的默认数据目录为 `~/.config/mihomo-pilot/`。首次添加会创建清单。新增和编辑时按提示输入地址，列表只显示名称。编辑保留原名称并替换地址；删除和修改在下一次构建或同步时生效。

```sh
mihomo-pilot sub add 我的订阅
mihomo-pilot sub list
mihomo-pilot sub edit 我的订阅
mihomo-pilot sub remove 我的订阅
```

已有用户可以一次性复制旧目录的 subscriptions.json、可选 base.yaml、proxy-domains.json、proxycheck.key 和 cache 到新目录。两套工具随后各自维护数据。如果两者都针对同一 ClashX Meta 使用 sync，两者会写入同一个 offerpilot.yaml，CLI 使用兼容锁避免并发写入。

## 构建与同步

```sh
mihomo-pilot build -o ~/Desktop/profile.yaml
mihomo-pilot sync --dry-run
mihomo-pilot sync
```

- **build** 默认写入当前目录的 `profile.yaml`，已有同名文件会被原子替换。测速使用单独的临时内核，不需要运行 ClashX Meta 的控制器。请将导出文件视作凭据保管。
- **sync --dry-run** 会访问订阅、测速、更新缓存并执行内核校验，输出 Ai 首选。它跳过写入最终配置与控制器重载。
- **sync** 先校验、检查控制器，再替换 `~/.config/clash.meta/offerpilot.yaml`。重载后核对每个组的成员与顺序，保留控制器的有效选择。重载或核对失败会尝试恢复并重载上一个目标文件。首次同步没有旧目标文件时，可能需要在客户端重新选择原配置。

## 新安装或独立配置

也可以直接在状态目录创建 `subscriptions.json`，格式如下。

```json
[
  {"name": "我的订阅", "url": "https://example.com/my-subscription"}
]
```

建议目录权限为 700，清单和密钥文件为 600。程序依次尝试内核版本 UA 和 clash.meta UA，要求订阅能返回带 proxies 数组的 YAML。内置基础模板包含国内和海外分流所需的公开规则源，首次使用需要能够下载规则。可放置自己的 base.yaml 覆盖模板，保留模板中 rules 所引用的 rule-providers；程序会重建 proxies、proxy-groups 和 rules。控制器地址、端口、DNS 等运行设置来自基础配置，首次同步前可先 build 检查。

| 设置 | 用法 |
| --- | --- |
| 内核路径 | `--core /path/to/mihomo`，默认使用 ClashX Meta 安装的私有内核 |
| 内核工作目录 | `--home DIR`，默认 ~/.config/clash.meta；决定规则文件位置和 sync 目标 |
| 配置与缓存目录 | `--state-dir DIR`，显式选择清单、模板、域名、密钥和缓存 |
| 控制器 | sync 默认连接 127.0.0.1:9090，可设 OFFERPILOT_API_PORT 和 OFFERPILOT_API_SECRET。请确保基础配置的 external-controller 与 secret 和运行的内核一致 |
| IP 信誉 | IPPure 无需密钥。proxycheck 从 PROXYCHECK_API_KEY 或状态目录的 proxycheck.key 读取密钥。将实测出口 IP 去重后发送到 proxycheck.io，有效评分缓存 24 小时 |
| 额外代理域名 | 在状态目录的 proxy-domains.json 写入 JSON 数组，例如 `["example.org"]` |

## IP 纯净度

每轮通过各可用节点访问 [IPPure](https://ippure.com/MyIP-Info-API)，将它返回的出口 IP 去重后查询 proxycheck。若 IPPure 没有返回有效 IP，则通过 Cloudflare 获取出口 IP。出口国家优先使用 proxycheck 的结果，缺失时采用 IPPure 的国家代码。

纯净度 = 100 − (IPPure 风险 × 60% + proxycheck 风险 × 40%)，最多保留一位小数。只有一方给出 0 到 100 的有效数字时，纯净度为 100 减去该风险分。两方均无有效评分时显示「未知」，Ai 排名沿用 50 分作为缺省值。节点详情可查看两方原始风险分及 IPPure 的住宅、广播 IP 标记。标记不额外扣分。

## 节点与策略

每次生成时先拉取已登记的来源。拉取失败时保留上一次下载的缓存并重新检测其中的节点，缓存没有七天期限。没有缓存的来源跳过。服务商成功返回空节点列表，则用空列表更新缓存。删除订阅后不会再读取该来源的缓存。

在线和缓存节点都必须通过本轮普通 HTTP 204 检测才会出现在配置中。启用「日本 Ai 候选」的分组还要求名称匹配日本、实测出口为 JP，且至少一次 ChatGPT 探测成功；按下方的 Ai 排名规则排序。没有此类分组时跳过 ChatGPT 探测。信誉服务不可用只会影响信誉信息及需要确认出口国家的筛选。

### Ai 排名

IP 纯净度衡量出口信誉，Ai 推荐分用于同一优先级内的排序。推荐分 = 纯净度 × 60% + ChatGPT 探测成功率 × 30 + 最快候选延迟 ÷ 本节点延迟 × 10。延迟取成功探测的中位数，零延迟计满 10 分。

优先选择 3 次探测全部成功、纯净度至少 60、延迟不超过 3000 ms 的节点。其余候选排在后面，状态列注明原因。纯净度未知时按 50 计分。没有达标节点时，从仍符合日本出口和连通要求的候选中按推荐分选出「降级首选」。分数相同时依次优先成功次数更多、延迟更低的节点，最后按名称排序。


如果全部节点都不可用，同步会加载不含订阅节点的配置，并保留上一份不同配置供回退。无成员的组使用 `REJECT`。显式配置的 `DIRECT` 成员和直连规则仍然有效。订阅读取、探测完成后，最终配置必须通过内核校验、控制器加载和分组核对。控制器离线或内核无法运行时，程序无法更改 Clash 正在使用的配置。

### 编辑分组和路由

在「管理策略组」可以新增、改名、删除和编辑所有组，包括初始的 Proxies、自动切换、Ai、Final。每组均可选择手动、故障切换或自动测速。动态成员来源可选普通可用节点、日本 Ai 候选、关键字、上次检测中指定的成员，也可只使用引用成员。引用成员可包含其他组、DIRECT 和 REJECT，按选择顺序排在动态节点前面。分组循环引用不能保存。自动测速和故障切换组可以编辑组内探测 URL、间隔、超时和期望状态码。

「接管默认规则」将海外及额外代理域名、通用 Ai 或最终 MATCH 指向选定分组。改名时引用与规则会跟随。删除分组会移除该组绑定的域名和其他组对它的引用；尚未转交的默认规则转为 REJECT。可随时让另一组接管。首次编辑会把初始分组和已有 `groups.json` 自定义组一并保存到 `policies.json`，保留旧文件。

「管理域名分流 → 管理直连与拒绝规则」可新增、修改和删除域名后缀或关键字规则，包括初始的 51talk 直连规则。这个清单优先于其他规则；后缀优先于关键字，子域名优先于父域名。保存前可查看域名重叠提示，保存后可查询完整匹配顺序。

### 预演、状态与定时同步

菜单的「应用这份预演配置」仅在当前菜单会话内有效。五分钟过期，或订阅清单、分组、域名、模板、内核或目标配置变化时，需要重新预演。预演会列出变化的基础配置项（例如 dns、mixed-port、rule-providers），不展示密钥或订阅地址。「重新检测并同步」依然会再次拉取订阅和测速。命令行的 `sync --dry-run` 只预演，不保留可应用的候选配置。

```sh
mihomo-pilot status
mihomo-pilot status --json
mihomo-pilot schedule install --minutes 60
mihomo-pilot schedule status
mihomo-pilot schedule remove
```

状态按数据目录保存，显示最近成功加载时间、最近一次运行结果、各来源是在线、使用缓存还是缺失，以及失败原因。`status` 和 `schedule install` 优先使用显式路径参数，其次使用菜单保存的路径。其他已有命令保留各自默认路径。定时同步由当前用户的 macOS LaunchAgent 执行，需要登录且 ClashX 控制器可用，安装软件本身不会创建任务。安装时记录内核、路径、控制器端口和间隔，不将密钥写入任务文件。如果控制器要求密钥，可将密钥保存在数据目录的 `controller.key`（建议权限 0600），或为任务进程提供 `OFFERPILOT_API_SECRET`。仅在当前终端导出的变量不会自动传入 launchd。需要改间隔或路径时先 remove 再 install。

## 订阅地址管理

「订阅地址管理」发布一份供电脑或手机通过 URL 导入的完整 Mihomo 配置。与维护服务商来源的「管理订阅」分开。

- **生成新订阅地址**。给地址取名，工具会读取本机当前的订阅、策略组和分流设置，重新检测并校验，再上传到服务器。
- **更新订阅地址**。选择已有地址，发布最新配置。URL 保持有效，客户端刷新同一个地址即可。未通过校验的配置不会上传，服务器会完整替换已发布的文件。
- **删除订阅地址**。撤销下载链接。设备已经下载的配置仍保留在设备上。
- **查看或复制订阅地址**。可以显示或复制 URL，安装 `qrencode` 后也可以显示二维码。
- **配置订阅服务器**。回车沿用当前地址，或输入自建服务的 HTTPS 根地址。该入口验证管理密钥并存入 macOS 钥匙串。

发布版包含节点、策略组、分流规则和规则集。客户端负责本机 DNS、监听端口和控制器设置。远程规则集使用 URL，发布版会移除其本机缓存路径。使用本地文件的规则集需要先改成可从设备访问的 HTTP(S) 规则集，或改成内联规则。生成与更新操作和本机 ClashX 的同步各自执行。手机和电脑可以独立设置刷新时间，Mac 离线时服务器仍提供最近一版。

订阅 URL 本身就是访问凭据，请只分享给需要使用的设备。服务器的部署说明见 [server/README.md](server/README.md)。

## 打包

`npm pack --dry-run` 查看清单，`npm pack` 生成可安装的 tarball。发布清单包含 CLI、Ruby 模块、安装向导、Skill、MCP 服务、公开基础模板、README 和包元数据。部署脚本与服务端环境文件不会打包。首版支持 macOS ClashX Meta；其他客户端可以自行验证导入 build 导出的 YAML。

## 用 Git 标签发布到 npm

将版本变更合入 main 后，推送与 package.json 版本完全对应的标签，例如 v0.1.0。GitHub Actions 验证提交属于默认分支，检查 CLI 和打包清单，再通过 OIDC 发布。稳定版本使用 latest，预发布版本使用 next。

npm 的 Trusted Publisher 配置为 GitHub 用户 linlangli、仓库 mihomo-pilot、工作流 publish.yml、环境 npm-production。

## 验证

`npm test` 验证 MCP 调用与 Skill 链接。用 `ruby test/client_auth.rb` 检查向导、权限和迁移，用 `python3 test/deploy_test.py` 检查部署注入和回滚。这些测试使用临时配置和模拟密钥。

`ruby test/policies.rb` 运行不依赖网络的策略测试。`MIHOMO_CORE=/path/to/mihomo ruby test/menu_flow.rb` 用临时目录、本地订阅服务和真实内核验证交互菜单、缓存重测、预演、加载和回退。推送 main、提交 PR 以及发版时都会运行这些测试。

### 跨设备刷新

在「订阅地址管理」里生成订阅地址，同一地址可以供多个客户端共用，再选择「查看或复制订阅地址」，将链接作为远程配置导入兼容 Mihomo YAML 的客户端。「暂停」让链接暂时无法下载，「恢复」重新启用同一个链接。「重置」会更换令牌，所有使用旧链接的客户端都需要重新导入。已经下载的配置副本仍保存在设备上。

为订阅地址开启自动更新后，`mihomo-pilot publish-refresh` 会检测一次节点，校验成功后统一更新由本机自动更新且未暂停的订阅地址。当前部署通过 macOS LaunchAgent `io.mihomo-pilot.publish-refresh` 每小时执行。Mac 离线时服务器继续分发上一次成功发布的版本。设备是否立即获取更新，取决于其客户端的刷新设置。
