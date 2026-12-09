# 鱼鱼双插件 · DeepSeek Harness 使用教程

本仓库包含两个鱼鱼插件源码，均运行在 **DeepSeek Harness（DSH）** 桌面端 / Web 端：

| 插件 | 目录 | 作用 | 版本 |
|---|---|---|---|
| **@yuyu/plugin-market** | 仓库根目录 | 鱼鱼插件市场：浏览/搜索/安装/升级鱼鱼自研与精选插件 | 0.2.12 |
| **yuyu-bot** | `yuyu-bot/` | DS Bot 主程序：把 DSH 变成多个长期存活的 Bot 团队，派单收单、群聊协作 | 7.0.12 |

> 这两个插件是**互补关系**：先装市场，可以从市场里一键装 yuyu-bot；也可以跳过市场直接装 yuyu-bot。

---

## 一、安装前确认

DSH 版本要求：

- 市场插件：`dsh >= 0.2.2-rc.5`（`< 0.3.0-0`）
- yuyu-bot：`dsh >= 0.2.2-rc.1`（Web 与 Desktop 均已测试）

查看当前 DSH 版本：打开 **设置 → 关于**，或命令行 `dsh --version`。

---

## 二、安装 @yuyu/plugin-market（插件市场）

### 方式 A：图形界面（推荐）

1. 打开 DeepSeek Harness 桌面端
2. 进入 **设置 → 插件（Plugins）**
3. 点 **添加插件**（Add plugin），选仓库根目录打出的 `yuyu-plugin-market-0.2.12.tgz`（或 git 源安装）
4. 添加后启用，重启 DSH 生效
5. 侧栏出现 **Plugins → Discover（发现）** 入口

### 方式 B：命令行

```bash
# 用 git 源安装（固定到 v0.2.12）
cd <profile目录>
pnpm add "git+https://fan-geo.com/plugins-git/yuyu-plugin-market.git#v0.2.12"

# 或命令行直接加 tgz
dsh plugin --profile <profile> add ./yuyu-plugin-market-0.2.12.tgz
```

### 装完后怎么用市场

打开 **Plugins → Discover**：

- 列表会显示鱼鱼索引源里的 **17 个插件**（自研 + 精选）
- 点插件卡片的 **安装** → 确认即可
- 已安装的可直接在卡片上 **更新**（逐个确认，不做后台自动装）
- 想加别的源：用 Discover 的 **Index sources** 对话框

---

## 三、安装 yuyu-bot（DS Bot 主程序）

### 方式 A：从市场装（最简单）

1. 先装好插件市场（见上）
2. 打开 **Plugins → Discover**
3. 找到 **yuyu-bot**，点安装
4. 重启 DSH
5. 首次打开会创建一个主 Bot，叫 **Chief**

### 方式 B：命令行 / 图形界面直接装

- dsh Desktop：**设置 → 插件**，添加 `yuyu-bot-7.0.12.tgz`
- 命令行：

```bash
dsh plugin --profile <profile> add ./yuyu-bot-7.0.12.tgz
```

### 装完后怎么用 yuyu-bot

装好就是一个 Bot 团队系统：

- **建 Bot**：`create_bot`（侧栏 Bot 列表里也能建）
- **群聊协作**：`create_group` 建群，`@Name` 派活
- **派单收单**：`message_bot` 给某个 Bot 发任务
- **任务板**：`group_goal` 设定群目标，分阶段派任务
- **记忆**：每个 Bot 有自己的长期记忆，团队有共享记忆
- **定时任务**：`schedule_create` 设定时派单
- **密钥**：Bot 要 API key 时用安全卡片申请，不暴露明文

### 从旧版升级（ds-bot / dsh-bot → yuyu-bot）

> 先卸载旧包再加 yuyu-bot。它们共用插件 id `bot`。你的团队、聊天、密钥、记忆都保留。

```bash
pnpm remove ds-bot   # 或 dsh-bot
pnpm add "git+https://fan-geo.com/plugins-git/yuyu-bot.git#v7.0.12"
```

---

## 四、验证安装

装完重启后，检查：

1. **市场**：侧栏出现 `Plugins → Discover`，能列出插件 → 安装成功
2. **yuyu-bot**：侧栏出现 Bot 列表，首次打开生成 `Chief` → 安装成功
3. **版本**：设置 → 关于，或 `dsh plugin list` 应显示 0.2.12 / 7.0.12

```bash
# 命令行核验插件
dsh plugin list --profile <profile>
```

---

## 五、常见问题

| 问题 | 原因 | 解决 |
|---|---|---|
| 市场里一条插件都没有 | 索引源读不到 | 见市场 README「关于预置索引源」自查：`curl` 索引 URL 应 200 |
| 装了 yuyu-bot 没出现 Chief | 重启了吗 | 装完必须重启 DSH |
| 从 ds-bot 升级后 Bot 没了 | 未先卸载旧包 | 先 remove 旧包再加 yuyu-bot（共用插件 id bot） |
| 版本不符装不上 | dsh 版本太低 | 升 DSH 到 `>= 0.2.2-rc.5` |

---

## 六、本仓库维护说明

本仓库由 **GitHub Actions 云端自动同步**，每 30 分钟检查上游 `fan-geo.com`：

- 上游 market / yuyu-bot 任一发布新版 → 自动拉取 → 提交 → 推送到本仓库
- 因此本仓库的 `package.json` / `yuyu-bot/` 始终接近上游最新

如需从本仓库自行打包安装：

```bash
# 市场（根目录）
cd <仓库克隆>
npm pack          # 或 pnpm pack, 得到 yuyu-plugin-market-0.2.12.tgz

# yuyu-bot（子目录）
cd <仓库克隆>/yuyu-bot
npm pack          # 得到 yuyu-bot-7.0.12.tgz
```

然后按上文的图形界面 / 命令行方式安装对应的 tgz 即可。
