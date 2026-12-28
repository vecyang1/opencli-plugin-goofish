# 🐟 opencli-plugin-goofish (闲鱼买手情报、SQLite SSOT 与证据链监控套件)

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL%203.0-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![OpenCLI](https://img.shields.io/badge/OpenCLI-Plugin-orange.svg)](https://github.com/jackwener/opencli)
[![Node: >=22.5](https://img.shields.io/badge/Node-%3E%3D22.5-green.svg)]()

> **聚焦只读买手研究、本地 SQLite 单一事实来源 (SSOT)、规则可解释性 (`pick`/`explain`)、证据链低价监控 (`watch`/Web 中控台) 与零依赖只读 MCP (`xy-chat-mcp`)。**

---

## ⚖️ 合规边界与双栈定位 (2026-10-07 平台规则)

- **平台规则硬边界**：闲鱼《法律声明》（2026-10-07 生效）明确禁止未获事先书面许可的第三方智能体/自动化程序访问或操作闲鱼账号、商品、订单或 IM，也禁止绕过验证码/人机校验。
- **非合规写入声明**：本仓库中的历史浏览器写入适配器（`edit` / `offline` / `relist` / `delete` / `chat` / `reply`）属于遗留 RPA 实验能力，**不能作为合规的自动发货或无人值守回复方案**。请勿在主卖家号上运行无人值守自动化。
- **官方与授权卖家通道**：商用发布、SKU/库存管理、订单履约与自动发货，请使用官方或授权服务商通道——如**闲管家开放平台**（`open.goofish.pro`）、**阿奇索/鱼店长**或**闲鱼官方开放平台 ISV**（`open.goofish.com`）。本仓库已包含脱敏后的 `/official` 闲管家控制台源码（默认 dry-run，服务端强门控，无真实凭据不执行写入）。
- **双栈分工（不重复造轮子）**：

| 维度 | `opencli-plugin-goofish`（本仓库） | [`fancyboi999/goofish-cli`](https://github.com/fancyboi999/goofish-cli) | 官方/授权通道（闲管家 / 阿奇索 / ISV） |
| :--- | :--- | :--- | :--- |
| **定位** | 买手情报、SQLite SSOT、`pick`/`explain` 规则引擎、证据链低价告警、只读 MCP (`xy-chat-mcp`) | 轻量卖家日常、原生 WebSocket IM、社区 MCP 与合规自查技能 | 合规商品/SKU/库存/订单履约与卡密发货正门 |
| **CLI 入口** | `xy-chat`、`xy-chat-mcp`、`opencli xianyu/goofish`（**不占用 `goofish` 命令名**） | `goofish`、`goofish-cli`（MCP）、`goofish-mcp` | 开放平台 OpenAPI / 后台控制台 |
| **状态** | 与社区版无二进制冲突，可并行安装 | 上游活跃维护（Apache-2.0），基础能力直接复用 | 生产卖家主通道 |

---

## ⚡ 核心能力一览

- 👤 **身份与主页画像**: `whoami`, `personal`, `account` (快速确认登录态、昵称、城市、粉丝、信用与认证状态)
- 📦 **历史订单与资产沉淀**: `orders` (支持跨页滚动与关键词/状态检索，单向沉淀至本地 SQLite SSOT)
- ⭐ **收藏夹与降价监控**: `favorites` (支持分类 Tab 筛选、提取降价幅度、在售/失效状态)
- 🛍️ **全网高级搜索与规则引擎**: `search`, `detail`, `sku`, `seller`, `recommend`, `pick`, `explain` (8+ 硬件原型配件过滤、价格地板拦截、低价陷阱评估与 4 步可解释审计)
- 📡 **证据链低价监控与中控台**: `watch`, `track`, `history`, `ui` (告警必带原商品链接、首末见时间、批次/单次快照标识与新鲜度；Web「本地对账」严格只读，不篡改历史计数)
- 🧩 **零依赖只读 MCP (`xy-chat-mcp`)**: 10 个纯本地 SQLite/规则工具（`xy_stats`、`xy_orders`、`xy_favorites`、`xy_candidates`、`xy_reviews`、`xy_pick`、`xy_explain`、`xy_tasks`、`xy_watch_evidence`、`xy_rules`），不启动浏览器、无写操作
- 💬 **私信与会话分析（只读优先）**: `inbox`, `messages`, `reviews`, `sync-chats` (提取历史沟通并动态投影卖家状态到 `candidates_view`)
- 📊 **消费分析与导出**: `reason`, `stats`, `export` (Markdown / HTML / JSON)

---

## 官方卖家通道控制台 (`/official`)

`/official` 的卖家 SKU 发布与订单履约只走闲管家公开文档内的开放 API (`https://open.goofish.pro`)：不复用闲鱼登录态，不调用未公开接口，不做 IM 自动回复或绕过风控。2026-10-07 生效的闲鱼规则明确禁止未获事先书面许可的第三方自动化程序操作账号、商品或订单；限速、换环境或多开不能替代授权。接入前先确认平台现行规则、闲管家当前授权范围与账号/类目资格。

```bash
xy-chat ui --port 3838
# 打开 http://127.0.0.1:3838/official
```

四个页面：`#sku` 发布队列（草稿 → 预检 → 创建到闲管家 → 上架 → 读回核对）、`#fulfillment` 订单履约（同步待发货 → 演练 → 发送 → 对账，卡密只显示掩码）、`#risk` 风险中心（凭据、规则确认、合作授权、允许类目/店铺、日上限）、`#audit` 审计日志（脱敏、分页、导出）。

SKU 草稿可选填写「原始 SKU 链接」（仅接受 http/https，最长 2048 字符；保存在本地草稿，不进入发往闲管家的 payload），在列表、编辑表单和详情抽屉中显示。订单快照会保存闲管家返回的商品 `item_id`，并派生「原商品链接」 `https://www.goofish.com/item?id=<item_id>`；只有当上游提供 id 时才会出现，已有订单需要重新同步后才有该字段。两条链接都只是运营定位参考，不保证商品仍在售或对应同一个 SKU，也不是闲管家 API 返回的官方回链。

**默认安全。** 未配置凭据时只做本地草稿与预检；live 写默认关闭。启动 server 前需在环境中设置 `XIAN_GUANJIA_APP_KEY` 和 `XIAN_GUANJIA_APP_SECRET`，并在风险页完成连接测试、规则确认、合作授权、允许类目/店铺白名单与确认短语后才能启用。未知的创建/发布/发货结果只允许读回对账，不会自动重试；卡密池、无卡密发货附言等后台 UI-only 配置仍在闲管家完成，控制台不保存卡密明文或买家 PII。

```bash
# 全量测试（使用临时 DB，不碰真实数据）
GOOFISH_DB=/tmp/goofish-test.db npm test

# 仅本地 QA：假上游 + 临时 DB，不连真实闲管家
GOOFISH_DB=/tmp/official-e2e.db PORT=3848 OFFICIAL_E2E_SEED=1 node src/official/e2e-server.js
```

官方通道没有沙箱；本仓库的自动验证使用假上游，**未执行真实闲管家 live 写入**。架构与门控见 [docs/architecture.md](docs/architecture.md)。

---

## 🚀 安装与启用

### 方式 1: 本地安装 CLI 启动器 + OpenCLI 适配器 (推荐)
```bash
# 1. 克隆本仓库到本地
git clone https://github.com/vecyang1/opencli-plugin-goofish.git
cd opencli-plugin-goofish

# 2. 安装非登录 Shell 安全的启动器至 ~/.local/bin (仅注册 xy-chat 与 xy-chat-mcp，不占用 goofish)
npm run install-cli

# 3. 安装适配器到 OpenCLI 本地覆盖目录 (同时注册 goofish 与 xianyu 两个站点名)
npm run install-adapters
```

- **非登录 Shell / `fnm` 兼容**：`npm run install-cli` 会在 `~/.local/bin/` 生成 POSIX 启动器，自动按 `PATH → ~/.local/share/fnm/aliases/default/bin → ~/.local/share/fnm/node-versions/* → /opt/homebrew/bin → /usr/local/bin` 解析 `node`；`xy-chat` 内部同样通过 `src/bridge.js` 的 `resolveOpenCliBin()` 与 `buildChildEnv()` 动态解析 `opencli` 并补齐 `PATH`，避免 cron / GUI / AI 客户端下报 `env: node: No such file or directory`。
- **双装无冲突**：`package.json` 的 `"bin"` 仅声明 `xy-chat` 与 `xy-chat-mcp`，可直接与 PyPI `fancyboi999/goofish-cli`（`goofish`）并行安装。

`install-adapters` 会把 `clis/goofish/*.js` 以**真实文件**复制到 `~/.opencli/clis/goofish/`，再生成一份 `site:` 行改为 `'xianyu'` 的副本到 `~/.opencli/clis/xianyu/`，重启守护进程，并以 `opencli list` / `--help` 同时列出两个站点的 `whoami` 作为回执。两点不能绕开：

- **OpenCLI 不加载符号链接**（v1.8.7 `dist/src/cli.js` 的 `listJsFiles` 只认真实目录与真实 `.js` 文件），把 `~/.opencli/clis/goofish` 做成软链会让 `opencli goofish *` 整站消失且没有任何报错。
- **命令按适配器里的 `site:` 字段注册，不按目录名**。直接把 `site: 'goofish'` 的文件复制进 `xianyu/` 目录不会得到 `opencli xianyu *`。

改完 `clis/goofish/` 之后必须重新运行 `npm run install-adapters`，否则正在运行的命令仍是旧副本；`npm test` 里的漂移守卫会在两处不一致时变红。

### 方式 2: 注册只读 MCP Server (`xy-chat-mcp`)
零运行时依赖（仅使用 Node.js >=22.5 内置 `node:sqlite` 与 `node:readline`）。在任意支持 stdio MCP 的 AI 客户端中添加：

```json
{
  "mcpServers": {
    "xy-chat-intel": {
      "command": "<YOUR_HOME>/.local/bin/xy-chat-mcp"
    }
  }
}
```

可与社区 `fancyboi999/goofish-cli` 的 `goofish` MCP 并存注册（`xy-chat-intel` 负责只读买手情报/SQLite SSOT/规则对账/告警证据；`goofish` 负责轻量卖家日常/IM）。

### 方式 3: 使用 OpenCLI 插件管理器
```bash
opencli plugin install ./opencli-plugin-goofish
```

### 4. 浏览器环境与动态 Profile 探测
自 `PR #2` 起，`xy-chat` 不再硬编码特定机器的 Chrome Profile 或扩展 `contextId`：
- **自动探测**：默认从 `opencli daemon status` 选择 `default` 或任意已连接的浏览器扩展上下文。
- **按需指定**：可通过环境变量显式绑定：
  - `GOOFISH_PROFILE_CONTEXT` 或 `OPENCLI_PROFILE`：指定 OpenCLI 扩展 `contextId` 或别名。
  - `GOOFISH_CHROME_PROFILE`：指定本地 Chrome Profile 目录名（仅在该目录实际存在时才会尝试拉起；未设置且本机存在 `Profile 38` 时保持兼容）。
- 为避免第三方扩展注入 iframe 引发 CDP 边界冲突，建议在独立、精简的 Chrome Profile 中登录闲鱼。若命令返回 `AUTH_REQUIRED`（退出码 `77`），请在对应浏览器窗口手动扫码登录。

### 5. 安全验证与人工处理
若闲鱼页面出现验证码、滑块、人脸或短信校验，本仓库返回 `SECURITY_BLOCK` 后请**在浏览器中手动完成验证**。本仓库不鼓励也不再维护/增强自动过验证码或风控绕过能力；如需合规自动化运营卖家业务，请切换至官方或授权 API 通道。

---

## 📖 命令完整手册 (Command Reference)

| 命令 | 类型 | 说明 | 核心参数与选项 |
| :--- | :--- | :--- | :--- |
| `opencli xianyu whoami` | `[read]` | 检查当前登录的闲鱼账号身份与信用等级 | `-f table/json/yaml` |
| `opencli xianyu personal` | `[read]` | 获取个人主页概览 (城市、粉丝、宝贝数、信用评级) | `-f table/yaml` |
| `opencli xianyu account` | `[read]` | 查看账号基本信息、实人认证、支付宝实名与身份信息 | `-f table/yaml` |
| `opencli xianyu orders` | `[read]` | 获取已买到的宝贝历史订单 (跨页翻页) | `[query] [--limit 50] [--status 全部] [--all]` |
| `opencli xianyu favorites` | `[read]` | 查看收藏夹宝贝与降价监控 | `[query] [--tab 全部/降价宝贝/有效宝贝] [--limit 30]` |
| `opencli xianyu published` | `[read]` | 获取个人发布在售与已卖出闲置列表 | `[query] [--limit 30] [--all]` |
| `opencli xianyu edit` | `[legacy-write]` | 遗留实验：编辑已发布宝贝（**非合规自动发货，主号请用官方 API**） | `<item_id> [--title] [--description_file] [--price] [--diagnose] [--submit]` |
| `opencli xianyu offline` | `[legacy-write]` | 遗留实验：下架宝贝（**主号请用官方 API**） | `<item_id> [--submit]` |
| `opencli xianyu relist` | `[legacy-write]` | 遗留实验：重新上架宝贝（**主号请用官方 API**） | `<item_id> [--submit]` |
| `opencli xianyu delete` | `[legacy-write]` | 遗留实验：删除已下架宝贝（**主号请用官方 API**） | `<item_id> [--submit]` |
| `opencli xianyu sold` | `[read]` | 获取闲鱼卖家已卖出的宝贝记录 (历史成交订单与价格) | `[query] [--limit 30] [--all]` |
| `opencli xianyu search` | `[read]` | 全网高级搜索二手商品 (地区/排序/价格/标签/降价/排除词) | `<query> [--region] [--sort] [--min-price] [--max-price] [--exclude] [--tags] [--page-num 1]` |
| `opencli xianyu suggest` | `[read]` | 获取闲鱼全网热搜词与搜索关键词联想补全 | `[query] [--limit 20]` |
| `opencli xianyu detail` | `[read]` | 获取指定商品详情与卖家信誉档案 | `<item_id>` |
| `opencli goofish checkout` | `[read]` | 读取验货宝下单预览的价格分项与合计（只读，不提交订单） | `<item_id> [-f table/json/yaml]` |
| `opencli xianyu seller` | `[read]` | 深度分析卖家画像、在售SKU全貌、历史买家评价与砍价博弈策略 | `<user_id/url/item_id> [--limit 20]` |
| `opencli xianyu recommend` | `[read]` | 提取商品页面「为你推荐」相似竞品、隐藏好价替代品与生态SKU | `<item_id/url> [--limit 20] [--filter all/same/gear/study]` |
| `opencli xianyu inbox` | `[read]` | 获取私信联系人列表 (向下虚拟滚动加载) | `[query] [--limit 30] [--scrolls 6] [--unread-only]` |
| `opencli xianyu messages` | `[read]` | 读取指定联系人聊天消息历史 (向上逆向滚动) | `<contact> [--limit 50] [--scrolls 5]` |
| `opencli xianyu chat` | `[legacy-write]` | 遗留实验：发送私信（**非合规自动回复**） | `<contact> <message> [--dry-run]` |
| `opencli xianyu reason` | `[read]` | 智能消费推断分析 (流水、高频卖家、待发货预警) | `[query] [--limit 50]` |
| `opencli xianyu stats` | `[read]` | 个人资产、订单待办与消息看板 | `-f table/yaml` |
| `opencli xianyu export` | `[read]` | 将订单或收藏导出为 Markdown、JSON 或 HTML 报表 | `[type orders/favorites] [--output path] [--file-type md/html/json]` |
| `opencli xianyu candidates` | `[read]` | 候选池管理与离线全文检索 (按品类/价格/卖家状态筛选) | `[query] [--category <cat>] [--keyword <kw>] [--min-price N] [--max-price N] [--exclude-ghosted] [--limit 50]` |
| `opencli xianyu reviews` | `[read]` | 卖家信誉与沟通记录评估 (活跃报价/已读不回/无货标注) | `[seller] [--status responsive/ghosted/unfit] [--sync] [--limit 50]` |
| `opencli xianyu pick` | `[read]` | 通用多品类候选聚合、正向必选过滤、风险卖家剔除与最优解推荐 | `[target] [--require] [--exclude] [--min-price N] [--max-price N] [--limit 20]` |
| `opencli xianyu watch` | `[read]` | 实时/定时监听新上架宝贝与降价动态 (配件过滤、低价地板拦截与真理库同步) | `[query] [--category <cat>] [--require] [--price-floor N] [--min-price N] [--max-price N] [--interval N] [--iterations 1]` |
| `opencli xianyu explain` | `[read]` | 契约对账与规则可解释性诊断器 (4步流水线推演: 配件过滤/品类对齐/底价拦截/捡漏突刺) | `<target> [--price N] [--target-price N] [--price-floor N] [--category <cat>]` |
| `xy-chat <cmd>` | `[cli]` | 统一独立命令行入口（**不再占用 `goofish` 名称**），共享契约与 SQLite SSOT | `doctor/whoami/orders/favorites/candidates/reviews/pick/watch/explain/ui/stats` |
| `xy-chat-mcp` | `[mcp]` | 零依赖只读 stdio MCP Server（纯本地 SQLite SSOT 与规则对账，无写操作） | `xy_stats/xy_orders/xy_favorites/xy_candidates/xy_reviews/xy_pick/xy_explain/xy_tasks/xy_watch_evidence/xy_rules` |

> **Web 中控台告警证据 API (2026-12-18 契约)**：`GET /api/tasks` 附带 `evidence` 摘要，`GET /api/tasks/:id/evidence?limit=500` 返回首末见时间、观测批次、单次快照标识与逐条时间线，`GET /api/history?task_id=` 支持按任务过滤，`GET /api/stats.stale_alerting_tasks` 统计过期告警任务；`POST /api/tasks/:id/scan`（「本地对账」）严格只读本地候选缓存，不联网、不写历史或计数。

---

## 💡 典型使用示例

### 1. 检查账号状态与一站式资产看板
```bash
opencli xianyu whoami -f table
opencli xianyu stats -f table
```

### 2. 跨页检索历史订单
```bash
# 检索最近 20 笔订单
opencli xianyu orders --limit 20 -f table

# 筛选包含「吉他」关键词的全部历史订单
opencli xianyu orders "吉他" --status 全部 -f table
```

### 3. 查看收藏夹并监控降价宝贝
```bash
# 查看降价分类下的所有收藏
opencli xianyu favorites --tab 降价宝贝 -f table
```

### 4. 全网二手高级搜索与比价
```bash
# 搜索「吉他」，按新发布排序，价格在 50~500 元之间，筛选「个人闲置」和「包邮」
opencli xianyu search "吉他" --sort new_publish --min-price 50 --max-price 500 --tags 个人闲置,包邮 --limit 10 -f table

# 区域精准筛选 (如: 筛选广东/珠三角地区的「nexg2」二手在售吉他)
opencli xianyu search "nexg2" --region 广东 --limit 10 -f table

# 获取平台实时热搜关键词或特定前缀联想词
opencli xianyu suggest -f table
opencli xianyu suggest "nexg" -f table

# 查看特定商品详情
opencli xianyu detail 1076198967894 -f yaml

# 深度分析卖家在售SKU全貌、历史买家评价与智能砍价博弈策略
opencli xianyu seller 4108054065 -f yaml

# 提取商品详情页「为你推荐」相似竞品与周边生态好价 SKU
opencli xianyu recommend 1076198967894 --filter same -f table
```

### 结算预览价格与字段口径 (checkout)
商品 ID 可直接从商品链接 `https://www.goofish.com/item?id=<id>` 获取：
```bash
opencli goofish checkout 100000000010 -f json
```

该命令只读取 `create-order-yhb` 预览接口，不会点击确认购买、领券、提交订单或付款。主要字段：

- `listing_price`：商品标价。
- `confirm_price`：验货宝预览确认价。
- `promotion_adjusted_price`：已使用优惠能够解释标价差额时的调整价。
- `promotion_amount`：已使用优惠金额；存在无法解析的已用优惠时为 `null`。
- `inspection_fee` / `postage`：验货费 / 运费。
- `checkout_preview_total`：预览合计，不是最终实付。
- `checkout_verified`：只有合计等于 `confirm_price + inspection_fee + postage` 且元/分字段无冲突时才为 `true`。
- `preview_only=true`、`is_final_payable=false`：始终表示只读预览。

接口返回 `FAIL_BIZ_*`、`SECURITY_BLOCK`、商品 ID 不一致、单位冲突或合计无法对账时，命令会失败，不输出看似可信的结算数字。

监控历史会保留 `listing`、`activity`、`coupon`、`displayed_card` 等全部价格口径；只有 `price_basis=listing` 的可信标价参与目标命中、当前最低价和历史最低价。普通 `watch` 的搜索卡片价格是 `displayed_card`，会继续入库并发送带口径的事件，但在取得可信详情标价前不会更新这些指标。没有口径的旧记录按 `legacy` 保留并展示，但不会触发这些指标；既有任务中的 legacy 数值不会被自动迁移或重算。

### 5. IM 私信会话管理与聊天记录回溯
```bash
# 列出最近 15 位联系人
opencli xianyu inbox --limit 15 -f table

# 向上加载回溯与「吉他小铺」的最近 20 条聊天记录
opencli xianyu messages "吉他小铺" --limit 20 -f table

# 空跑测试回复
opencli xianyu chat "吉他小铺" "你好，请问宝贝还在吗？" --dry-run -f table

# 正式发送私信
opencli xianyu chat "吉他小铺" "你好，请问宝贝还在吗？" -f table
```

### 6. 全自动周期监控、多图质检与 Webhook 告警
```bash
# 周期性监控「恩雅 NEXG 2N 尼龙款」，自动剔除钢弦版与配件，超预算不报警，推送 Webhook 与桌面横幅
xy-chat watch "nexg 2n 尼龙" \
  --category nexg2_nylon \
  --max-price 2500 \
  --iterations 1 \
  --diff-only \
  --webhook http://127.0.0.1:9423/webhook/goofish \
  --webhook-token "$WEBHOOK_BEARER_TOKEN" \
  --notify

# 配合 Cadence 定时任务卡片验证
python3 scripts/validate_cadence_card.py cadence-records.md
```

### 7. 数据报表导出
```bash
# 导出历史订单为 Markdown 流水清单
opencli xianyu export orders --limit 50 --output ./my-orders.md

# 导出收藏夹为美观的 HTML 交互报表
opencli xianyu export favorites --file-type html --output ./my-favorites.html
```

### 8. 规则可解释性推演与契约对账 (explain / diagnose)
支持对商品标题、标价、描述或已有候选商品进行 4 步流水线推演（配件杂音过滤、品类智能对齐、底价占位拦截、捡漏突刺告警）：
```bash
# 诊断低价定金/配件引流帖（触发底价拦截）
opencli xianyu explain "AeroBand PocketDrum 2 Ultra 空气架子鼓 全套" --price 88

# 诊断配件拆单（单只鼓棒/丢了一只，触发配件杂音拦截）
opencli xianyu explain "Areoband空气鼓棒（只有一个鼓棒 另一个丢了）" --price 150

# 诊断正向捡漏突刺（标价低于目标价，触发突刺告警）
opencli xianyu explain "AeroBand PocketDrum 2 Max 纯白双鼓棒双脚擦全套 箱说全" --price 650 --target-price 700

# 也可以直接针对 SQLite SSOT 中已有商品 ID 进行回溯对账
opencli xianyu explain 1074341458523
```


---

## 🛠️ 技术架构与第一性原理

1. **虚拟滚动技术适配 (Virtual List Downward Loading)**:
   闲鱼联系人列表采用 `.rc-virtual-list-holder` 进行动态 DOM 渲染。适配器自动在浏览器内执行分段步进滚动并派发 `scroll` 事件，动态捕获所有离屏联系人数据。
2. **逆序消息流回溯 (Reverse Message Scroll Loading)**:
   聊天窗口为 `#msg-list-container` 逆向滚动容器。适配器通过对容器 `scrollTop = 0` 的精准触发，自动拉取历史聊天气泡并解析发送者角色、文字与富文本链接。
3. **SPA 状态自愈与认证校验 (Self-Healing Auth)**:
   每个命令均包含轻量级会话嗅探机制，当检测到登录态失效时精准抛出 `AuthRequiredError`，引导用户在 Chrome 浏览器中无缝续期。
4. **单一本源真理库与单向数据流 (SSOT & Unidirectional Data Flow)**:
   本地持久化原生集成 Node.js 内置 SQLite (`node:sqlite`)。无论通过 `opencli xianyu`、`opencli goofish` 还是 `xy-chat` 调用，所有操作统一按优先级解析至权威真理库（`GOOFISH_DB` > `GOOFISH_DATA_DIR` > `~/data/goofish.db` > `<cwd>/data/goofish.db`），所有实时抓取动作自动单向写回真理库，杜绝数据分裂。
5. **通用硬件原型与契约优先过滤 (Universal Archetypes & Contract-First)**:
   数据入库遵循严格 Schema 契约校验与防降级更新守卫（`CASE WHEN`）；涵盖 8 大消费电子与数码硬件原型（吉他、扩展坞、相机、掌机、数位屏、耳机、PC硬件、手机平板）的专用配件过滤网；支持动态注册商品规则与正向必选词（`--require`）；内置多图瑕疵提取与价格底线拦截守卫（51 个单元与对抗性测试用例 100% 覆盖通过）。


---

## Agent 接入与分布式共建

Agent接入后可自行推理, 也可以完善和提交回改进。

- **自主推理与执行**：Agent 接入本仓库后，可通过 `--help`、结构化输出或内置诊断命令自行推理调用链路与参数契约，无需人工逐步拆解。
- **分布式改进与回馈**：当在实际使用中由 Agent 扩展了新适配器、修复了边界问题或优化了工作流，欢迎直接让 Agent 运行测试套件并通过 `gh pr create` 提交改进，共同演进本仓库。

## 📄 许可证

本项目采用 [AGPL-3.0-or-later](LICENSE) 协议开源。
