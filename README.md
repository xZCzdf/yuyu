# @yuyu/plugin-market（0.2.2）

装它之后，DSH 的 **Plugins → Discover** 里直接出现鱼鱼插件源；在列表里选产品、点安装、确认即可。
更新同样是卡片上的按钮，逐个确认，不做后台自动安装。

- 预置索引：`https://fan-geo.com/private-idx-c313ab939797161134412515e07558ebd4ae6fc0/index.json`（唯一预置源；自行加源请用 Discover 的 Index sources 对话框）
- 索引里的包分两种形态：git 源（`https://fan-geo.com/plugins-git/<repo>.git` + 固定 commit）与 npm 源（走公共 registry）；tgz 只作下载备份，不是安装主路径

## 关于预置索引源（0.2.2 起写在这里）

**预置的这个索引源是鱼鱼自己的源，不是 DSH 官方源，也不是第三方公共源。它的可用性由鱼鱼负责。**

这不是免责话术，是这次事故的根因：0.2.1 预置的是不带端口的 `https://fan-geo.com/plugins/index.json`，而站点 443 已按要求关闭，学员装了市场后「读不到索引源」——市场界面在，条目一条没有。0.2.2 把预置源改成带端口的形式，并在下面给出当场自查的方法。

出问题时的自查顺序：

```bash
# 1. 索引本身能不能取到（应 200，并给出字节数）
curl -sS -o /tmp/index.json -w '%{http_code} %{size_download}\n' https://fan-geo.com/private-idx-c313ab939797161134412515e07558ebd4ae6fc0/index.json

# 2. 取到了就看格式与条数（应 format=1）
python3 -c "import json;d=json.load(open('/tmp/index.json'));print(d['format'],len(d['plugins']))"

# 3. 条目里的 git 源能不能拉（抽一条）
curl -sS -o /dev/null -w '%{http_code}\n' https://fan-geo.com/plugins-git/dsh-doubao-live.git/info/refs
```

第 1 步就失败，是源端的问题，归鱼鱼；第 1 步通过而第 3 步失败，是仓或路径的问题，同样归鱼鱼。两条都通过却装不上，才是宿主侧或包本身的问题。

## 作者署名与著作权

- **作者 / 权利方**：`NOT_VERIFIED: 待主人确认主体名称`
- **官方网站**：<https://fan-geo.com>
- **品牌标识**：「鱼鱼 Bot」（未注册商标，不使用注册商标标记）
- **著作权口径**：本插件我方自有手写源码（`lib/index.js`、`lib/client.js`，零编译步骤、无外部前端框架依赖）与原创文案/美术作品，自创作完成即产生著作权，登记与否不影响权利存在。宿主侧依赖包（`@deepseek-ai/dsh-plugin-market`、`@deepseek-ai/dsh-client-ui-plugin-market`）仍归各自原权利人并沿用原许可证。
- **使用与禁止边界**：未经权利人书面授权，禁止改品牌标识、换皮套壳、删除权属与治理文件，或进行未经授权的再分发与模型训练；完整条款见 `AUTHORSHIP.md` 与 `WARNING-AI.md`。本包遵循「一包一码／包外台账」离线溯源边界，零后台遥测上报。

---

## 📖 使用教程

**在 DeepSeek Harness 里怎么装这两个插件（市场 + yuyu-bot）、怎么用、常见问题，看 [USAGE-GUIDE.md](./USAGE-GUIDE.md)。**
