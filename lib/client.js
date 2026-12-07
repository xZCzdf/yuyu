// 鱼鱼市场（YuYu Market）· 浏览器半 · 单文件经典脚本
//
// 为什么不是 ESM：宿主把每个 client bundle 当**经典脚本**注入，协议是
//   window.__ModuleLoader__.load({ id, factory: require => { …; return module.exports } })
// （@deepseek-ai/dsh-client-modules/src/client/system.ts:215-224：脚本执行后没有注册该 id 就报
//  `loaded without registering "…" via __ModuleLoader__.load`；ESM 的 import/export 会被当解析错误）。
//
// 0.2.8 界面改版按《MARKET-UI-SPEC.md》与《STYLE-BASELINE-v1.md》：
//   主分组轴按 index.json 的 metadata.category（self＝自研在前、curated＝精选插件在后，空组隐藏）；
//   四方形块状卡片响应式网格（宽屏 4 列 / 中屏 3 列 / 窄屏 2 列 / 手机 1 列块卡）；
//   状态降级为吸顶四枚筛选胶囊（全部 / 待处理 / 可安装 / 已安装），取消原 G1–G5 折叠分区；
//   组内沿用索引声明序（有搜索词时按匹配度优先），四态齐备（加载骨架 / 空搜索 / 已装 / 可更新）。
//
// 判据铁律：**只看状态位，整串子串判断一律不用。**
//   stateSlot = sub.split('｜')[0].trim()；desc = 第一个「｜」之后的全部
//
// 数据与判定仍全部取自宿主，不复制任何判定：
//   能不能升        BundleInfo.update?: 'registry' | 'git'      dsh-plugin-manager/src/types.ts:108-114
//   有没有新版本    MarketListingEntry.installation.status       dsh-plugin-market/src/index.ts:538-544
//   这一版能不能升  MarketListingVersion.update                  dsh-plugin-market/src/index.ts:513-521
//   分类字段        entry.metadata?.category === 'self' ? 'self' : 'curated'
//   页面通道        slots 给 tab 的 props：install / update / openPackage
window.__ModuleLoader__.load({
  id: '@yuyu/plugin-market',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement
    const NS = 'yuyuMarket'
    const MARKET_VERSION = '0.2.11'

    // ---------- 文案（现有状态/操作/排错文案一字未改；新增分类与四态文案） ----------
    const zh = {
      title: '鱼鱼市场',
      searchPlaceholder: '搜索名称或关键词（{n} 个）',
      chipAll: '全部 {n}',
      chipWorkbench: '工作台 {n}',
      chipTodo: '待处理 {n}',
      chipInstall: '可安装 {n}',
      chipInstalled: '已安装 {n}',
      groupTodo: '待处理',
      groupInstall: '可安装',
      groupInstalled: '已安装',
      descTodo: '有新版可以动的先放最上面。',
      descInstall: '索引里有、本机没有。默认展开。',
      descInstalled: '本机已装。默认折叠。',
      collapse: '收起',
      expand: '展开',
      badge0: '可升级',
      badge1: '需重装',
      badgeRegistry: '可在插件页升级',
      badgeGitOther: '需换版本',
      badge2: '可安装',
      badge3: '最新',
      badge4: '来源不支持升级',
      badge5: '状态未知',
      badgeRemovableUnknown: '可卸载性未知',
      badge6: '与当前 DSH 不兼容',
      badge7: 'DSH 自带',
      badgeDifferent: '版本不一致',
      badgeIncompatVersion: '本版不兼容',
      groupIncompatible: '装不了',
      descIncompatible: '本机没装、当前 DSH 也装不了。既不算已装，也不算可安装。',
      hintReinstall: '要换版本请到「插件」页卸载后再装。',
      hintRemovableUnknown: '宿主这次没给这个包的数据，可卸载性未知；先别卸载。',
      install: '安装',
      confirmInstall: '再点一次「安装」确认装 v{v}（豁免件不代替你确认）',
      update: '升级',
      more: '展开详情（{n} 字）',
      less: '收起详情',
      noDesc: '（索引未给描述）',
      notCompatible: '与当前 DSH 不兼容',
      hintRegistry: '到「插件」页升级。',
      hintGitOther: '索引里那一版不是原仓库的提交。',
      hintPickVersion: '本版不兼容；可在「插件」页选其它版本。',
      installFailureNoteShort: '装不上？先别关、先别重试。存下对话框里那行报错；有「查看安装详情」就打开，把命令、退出码、日志里相关的几行一起存下来。删掉密码、令牌、带签名的下载链接和带用户名的本机路径，再发给我们。',
      installFailureNoteBody: '对话框里那行报错就是失败原因，要先存——终端输出有时不含它（例如 pnpm 已经装成功，但宿主判定包不兼容或不是插件包）。安装详情默认折叠，里面的「复制」只复制终端输出；安装位置、命令、退出码和完整日志路径是分开显示的，要另存一份。详情里会标一条「完整日志」的路径，文件名可能是 pnpm.log，也可能是别的（例如 git.log）。光有路径没用，我们看不到你机器上的文件——能从那条路径打开日志，就把里面与这次安装相关的几行一起存下来发我们；打不开就发你已经存下的那行报错。点「重试」或关掉对话框，会清掉对话框里显示的报错和日志路径（磁盘上的日志文件通常还在）。顺序：先存报错 → 有详情就打开、把上面几项存下来 → 再重试。只点那种不给任何权限的普通「重试」，最多两次；如果按钮会让你批准某个东西才能继续，别点，把存下来的发我们。如果对话框已经关了、而安装还在后台跑，去「插件」页的「已安装」看看有没有重新打开它的入口，有就打开、照样先存证；没有入口也别重新装一遍，把已经存下的发我们就行。发送前请删掉：内部地址、密钥或令牌、带签名的下载链接、私有包名（例如 @private/package@version）、带用户名的本机路径（例如 /Users/你的用户名/…），以及 registry 地址里可能带的用户名和密码（形如 https://用户:密码@源地址）。错误码和报错正文请保留，不要整段删。',
      emptyIndexTitle: '索引暂时取不到',
      emptyIndexBody: '本地已装的 {n} 个包仍可查看。',
      emptyAllTitle: '这里还没有内容',
      emptyAllBody: '检查插件源地址，或稍后再来。',
      emptySearchTitle: '没找到「{q}」',
      clearSearch: '清空搜索',
      retry: '重试',
      loading: '正在读取索引…',
      groupEmptyTitle: '这个分组暂时没有内容',
      groupEmptyBody: '换个分组，或清空筛选看看全部。',
      groupProvided: 'DSH 自带',
      descProvided: '随 DSH 安装一起提供，没装进本机配置；只在「全部」里出现。',
      verMismatch: '已装 {a} · 索引提供 {b}',
      resultCount: '筛选结果 {n} 个',
      // 新增：分类卡片网格与四态文案（MARKET-UI-SPEC.md）
      catSelf: '自研',
      catCurated: '精选插件',
      catBadgeSelf: '自研',
      catBadgeCurated: '精选',
      descCatSelf: '鱼鱼自研与维护的核心插件。',
      descCatCurated: '筛选接入的第三方与社区精选插件。',
      loadingIndex: '正在读取鱼鱼市场插件索引…',
      emptySearchBodySpec: '没找到「{q}」，换个关键词或清空筛选看看全部插件。',
      installedLatestLabel: '已安装最新版本',
      updateAvailableHint: '发现新版本，点「升级」即可更新到 v{v}',
      workbenchBadge: '工作台',
      statusVersion: '鱼鱼市场 v{v}',
      statusIndexLabel: '索引',
      statusIndexNone: '未配置',
      statusFetchLoading: '正在拉取索引…',
      statusFetchOk: '成功 {n} 条（{t}）',
      statusFetchFail: '拉取失败：{reason}',
      statusRefresh: '刷新',
      indexFailBanner: '索引读取失败：{reason}，当前卡片来自缓存',
      localOnlySummary: '本机自装（不属市场）· {n} 个（默认折叠，不可在此安装或升级）',
      localOnlyTag: '本机自装 · 不属市场',
      creditPrefix: '贡献者：',
    }
    const en = {
      title: 'YuYu Market',
      searchPlaceholder: 'Search name or keyword ({n})',
      chipAll: 'All {n}',
      chipWorkbench: 'Workbench {n}',
      chipTodo: 'To do {n}',
      chipInstall: 'Installable {n}',
      chipInstalled: 'Installed {n}',
      groupTodo: 'To do',
      groupInstall: 'Installable',
      groupInstalled: 'Installed',
      descTodo: 'Anything with an update comes first.',
      descInstall: 'In the index, not on this machine. Shown by default.',
      descInstalled: 'Installed here. Folded by default.',
      collapse: 'Collapse',
      expand: 'Expand',
      badge0: 'Update',
      badge1: 'Reinstall',
      badgeRegistry: 'Update on the Plugins page',
      badgeGitOther: 'Another version needed',
      badge2: 'Install',
      badge3: 'Latest',
      badge4: 'Source cannot update',
      badge5: 'Unknown',
      badgeRemovableUnknown: 'Removability unknown',
      badge6: 'Incompatible with this DSH',
      badge7: 'Bundled with DSH',
      badgeDifferent: 'Version differs',
      badgeIncompatVersion: 'This version is incompatible',
      groupIncompatible: 'Cannot install',
      descIncompatible: 'Not installed here, and this DSH cannot install it — counted as neither.',
      hintReinstall: 'Uninstall it on the Plugins page before installing another version.',
      hintRemovableUnknown: 'The host did not report this bundle, so whether it can be removed is unknown; do not uninstall yet.',
      install: 'Install',
      confirmInstall: 'Click Install again to confirm v{v} (an exemption does not confirm this install)',
      update: 'Update',
      more: 'Details ({n} chars)',
      less: 'Hide details',
      noDesc: '(the index gives no description)',
      notCompatible: 'Not compatible with this DSH',
      hintRegistry: 'Update it on the Plugins page.',
      hintGitOther: 'The listed version is not a commit of the installed repository.',
      hintPickVersion: 'This version is incompatible; pick another version on the Plugins page.',
      installFailureNoteShort: 'Install failed? Do not close the dialog or click retry yet. Save the error line in the dialog; if "View install details" is shown, open it and save the command, exit code, and relevant log lines. Remove passwords, tokens, signed URLs, and local paths with your username before sharing.',
      installFailureNoteBody: 'The error line shown in the dialog is the failure reason — save it first, because terminal output may not contain it (for example when pnpm succeeds but the host marks the package incompatible or not a plugin). Install details start collapsed, and its Copy button only copies terminal output; location, command, exit code, and full log path are shown separately, so save them too. The details show a "Full log" path (often pnpm.log or git.log). We cannot read files on your machine — if you can open that file, send the lines related to this install; otherwise send the error line you saved. Clicking Retry or closing the dialog clears the shown error and log path (the log file on disk usually remains). Order: save the error line -> open details and save the items above -> retry at most twice using only a plain Retry button that does not ask for extra permissions. If a button asks to approve something to continue, stop and send what you saved. If the dialog is closed while an install runs in the background, check the Plugins page Installed tab to reopen it; if there is no entry, do not reinstall — just send what you saved. Before sending, redact internal addresses, secrets or tokens, signed download URLs, private package names, local paths containing your username, and any username:password in a registry URL. Keep error codes and error messages.',
      emptyIndexTitle: 'Cannot reach the index right now',
      emptyIndexBody: '{n} locally installed package(s) can still be viewed.',
      emptyAllTitle: 'Nothing here yet',
      emptyAllBody: 'Check the plugin source URL or try again later.',
      emptySearchTitle: 'No match for "{q}"',
      clearSearch: 'Clear search',
      retry: 'Retry',
      loading: 'Reading index…',
      groupEmptyTitle: 'Nothing in this group yet',
      groupEmptyBody: 'Switch groups or clear filters to see everything.',
      groupProvided: 'Bundled with DSH',
      descProvided: 'Provided with DSH rather than installed into the profile; shown in All only.',
      verMismatch: 'Installed {a} · Index offers {b}',
      resultCount: '{n} results',
      // Added: category card grid & 4 states
      catSelf: 'First-party',
      catCurated: 'Curated',
      catBadgeSelf: 'First-party',
      catBadgeCurated: 'Curated',
      descCatSelf: 'First-party plugins built and maintained by the YuYu team.',
      descCatCurated: 'Selected third-party and community plugins.',
      loadingIndex: 'Loading YuYu Market plugin index…',
      emptySearchBodySpec: 'No match for "{q}". Try another keyword or clear filters to see all plugins.',
      installedLatestLabel: 'Latest version installed',
      updateAvailableHint: 'New version available — click Update to upgrade to v{v}',
      workbenchBadge: 'Workbench',
      statusVersion: 'YuYu Market v{v}',
      statusIndexLabel: 'Index',
      statusIndexNone: 'Not configured',
      statusFetchLoading: 'Fetching index…',
      statusFetchOk: 'Loaded {n} items ({t})',
      statusFetchFail: 'Fetch failed: {reason}',
      statusRefresh: 'Refresh',
      indexFailBanner: 'Index fetch failed: {reason} — showing cached cards',
      localOnlySummary: 'Locally installed (not from market) · {n} (collapsed, read-only)',
      localOnlyTag: 'Local install · non-market',
      creditPrefix: 'Contributor: ',
    }

    // 状态位是判据的锚，固定不随语言变——本地化只做 UI 文案。
    const SLOT = Object.freeze({
      update: '有新版本',
      installed: '已装',
      latest: '最新',
      blocked: '这份安装来源不支持升级',
      blockedKey: '不支持升级',
      incompatible: '与当前 DSH 不兼容',
      incompatVersion: '本版与当前 DSH 不兼容',
      different: '与索引提供的版本不同',
      indexOffered: '索引提供',
      provided: 'DSH 自带',
      removableUnknown: '可卸载性未知',
      separator: '｜',
    })

    // 兼容旧导出保留；0.2.8 起不再承担排序权重（改为 metadata.category === 'self' 判定）。
    const OFFICIAL = new Set(['鱼鱼 Bot', '鱼鱼插件市场', '鱼鱼技能包'])

    const EMPTY = Object.freeze({ bundles: [], entries: [], elsewhere: [], loading: false, problems: [], indexFailed: false, indexUrls: [], lastFetchCount: null, lastFetchAt: null, lastFetchError: null })

    /** A localized text (string or language map) as the active-fallback string. */
    const text = (value, fallback) => {
      if (typeof value === 'string') return value
      if (value === undefined || value === null) return fallback
      return value.zh ?? value.en ?? fallback
    }

    /** Unwrap a remote result `{ ok, value }` envelope. */
    const call = async (promise) => {
      const answer = await promise
      if (answer === null || typeof answer !== 'object' || !('ok' in answer)) return answer
      if (answer.ok !== true) throw new Error(answer.error?.message ?? 'remote call refused')
      return answer.value
    }

    /** 宿主的兼容性判定：compatible!==false 或主人做过豁免（exempted）都算能装。 */
    const compatibleOf = (version) => version?.compatibility?.compatible !== false
      || version?.compatibility?.exempted === true

    /** 分类归属唯一判据：仅显式 metadata.category === 'self' 归自研，缺失或非法一律归 curated（精选插件）。 */
    const normalizeCategory = (value) => value === 'self' ? 'self' : 'curated'

    /** One index entry with the host's own facts attached; never a verdict of ours. */
    const describe = (entry, bundle, indexOrder, rawMeta) => {
      const versions = entry.versions ?? []
      const version = entry.defaultVersion ?? versions[0]?.version
      const chosen = versions.find(candidate => candidate.version === version) ?? versions[0]
      const install = chosen?.install
      const installation = entry.installation ?? { status: 'not-installed' }
      const updatable = bundle?.update === 'git' && chosen?.update === true && install?.spec !== undefined
        ? { version: chosen.version, spec: install.spec }
        : undefined
      const blocked = installation.status !== 'update-available' || updatable !== undefined
        ? undefined
        : bundle === undefined
          ? 'unknown'
          : bundle.update === undefined
            ? 'no-channel'
            : bundle.update === 'registry'
              ? 'registry'
              : 'git-other'
      // 缺省兜底规则（MARKET-UI-SPEC.md §1.1）：缺失或非法一律落 curated，绝不把第三方包错标为自研。
      const category = normalizeCategory(entry.metadata?.category)
      const keywords = Array.isArray(entry.metadata?.keywords)
        ? entry.metadata.keywords.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const isWorkbench = keywords.includes('工作台') || keywords.includes('workbench')
      const author = String(entry.metadata?.author ?? rawMeta?.author ?? entry.author ?? '').trim()
      const copyright = String(entry.metadata?.copyright ?? rawMeta?.copyright ?? '').trim()
      return {
        name: entry.name,
        title: text(entry.title, entry.name),
        description: text(entry.description, ''),
        category,
        keywords,
        isWorkbench,
        author,
        copyright,
        indexOrder: typeof indexOrder === 'number' ? indexOrder : 0,
        version,
        spec: install?.spec,
        registry: install?.registry,
        installation,
        removable: bundle === undefined || bundle.removable === undefined ? undefined : bundle.removable === true,
        compatible: compatibleOf(chosen),
        installableElsewhere: compatibleOf(chosen) !== true
          && versions.some(candidate => compatibleOf(candidate) === true),
        updatable,
        blocked,
        replaceable: compatibleOf(chosen) === true,
        exempted: chosen?.compatibility?.exempted === true,
      }
    }

    /**
     * Build the market from a browser plugin context.
     * @param ctx - the browser plugin context (remote only; slots and locale stay here).
     */
    const createMarket = (ctx) => {
      let snapshot = EMPTY
      const listeners = new Set()
      let disposed = false
      let generation = 0

      const emit = (next) => {
        if (disposed) return
        snapshot = { ...snapshot, ...next }
        for (const listener of listeners) listener()
      }
      const note = (problems, value) => {
        const message = String(value?.message ?? value)
        if (!problems.includes(message)) problems.push(message)
      }

      const readIndexes = async (bundlesByName, problems, force) => {
        const sources = await call(ctx.remote.pluginMarket.listIndexes())
        const list = Array.isArray(sources) ? sources : []
        const indexUrls = list.map(item => String(item?.url ?? '').trim()).filter(Boolean)
        const entries = []
        const seen = new Set()
        let usable = 0
        let lastFetchedAt = null
        const MAX_PAGES = 20
        for (const source of list) {
          const rawMetaMap = new Map()
          if (typeof fetch === 'function' && typeof source?.url === 'string' && source.url.startsWith('http')) {
            try {
              const res = await fetch(source.url, { cache: 'no-store' })
              if (res.ok) {
                const rawJson = await res.json()
                for (const item of rawJson?.plugins ?? []) {
                  if (item?.name) {
                    rawMetaMap.set(item.name, {
                      author: item.metadata?.author ?? item.author ?? '',
                      copyright: item.metadata?.copyright ?? '',
                    })
                  }
                }
              }
            } catch {}
          }
          const localNames = []
          let sourceOk = 0
          let snapshotAt
          let restarted = false
          let gaveUp = false
          let offset = 0
          for (let page = 0; page < MAX_PAGES; page += 1) {
            const query = { text: '', sort: { kind: 'index' }, offset, limit: 100 }
            if (page === 0 && force === true && !restarted) query.refresh = true
            else if (page > 0 && snapshotAt !== undefined) query.fetchedAt = snapshotAt
            let answer
            try {
              answer = await call(ctx.remote.pluginMarket.search(source.url, query))
            } catch (error) {
              note(problems, error)
              break
            }
            sourceOk += 1
            const at = answer?.fetchedAt
            if (page === 0) snapshotAt = at
            if (at !== undefined && at !== null) lastFetchedAt = at
            else if (at !== undefined && snapshotAt !== undefined && at !== snapshotAt) {
              for (const name of localNames) {
                const pos = entries.findIndex(e => e.name === name)
                if (pos >= 0) entries.splice(pos, 1)
                seen.delete(name)
              }
              localNames.length = 0
              sourceOk = 0
              if (restarted) {
                problems.push(`${source.url}：翻页期间索引持续变化，已放弃本源的翻页`)
                gaveUp = true
                break
              }
              restarted = true
              snapshotAt = undefined
              offset = 0
              page = -1
              continue
            }
            for (const entry of answer?.entries ?? []) {
              if (seen.has(entry.name)) continue
              seen.add(entry.name)
              localNames.push(entry.name)
              entries.push(describe(entry, bundlesByName.get(entry.name), entries.length, rawMetaMap.get(entry.name)))
            }
            const next = answer?.nextOffset
            if (next === null || next === undefined) break
            offset = next
            if (page === MAX_PAGES - 1) problems.push(`${source.url}：条目超过 ${MAX_PAGES * 100} 条，只读到前 ${MAX_PAGES * 100} 条`)
          }
          if (gaveUp !== true && sourceOk > 0) usable += 1
          if (source?.error !== undefined && sourceOk === 0) problems.push(`${source.url}：${source.error}`)
        }
        // 重编号 indexOrder，确保撤销重翻后依然严格按最终索引声明序单调递增
        for (let i = 0; i < entries.length; i += 1) entries[i].indexOrder = i
        if (list.length === 0) problems.push('未配置任何插件索引地址')
        return {
          entries,
          failed: list.length === 0 || usable === 0,
          indexUrls,
          fetchedAt: lastFetchedAt ?? Date.now(),
        }
      }

      const refresh = async (force) => {
        if (disposed) return
        const mine = ++generation
        emit({ loading: true, problems: [], indexFailed: false })
        const problems = []
        let bundles = []
        let entries = []
        let elsewhere = []
        let indexFailed = false
        let indexUrls = Array.isArray(snapshot.indexUrls) ? snapshot.indexUrls : []
        let lastFetchAt = Date.now()
        try {
          const listed = await call(ctx.remote.pluginManager.listBundles())
          const rows = Array.isArray(listed) ? listed : (listed?.bundles ?? [])
          bundles = rows.map(row => ({
            name: row.name,
            version: row.version,
            update: row.update,
            installed: row.installed,
            removable: row.removable,
          }))
        } catch (error) {
          note(problems, error)
        }
        const listed = new Set()
        try {
          const byName = new Map(bundles.map(bundle => [bundle.name, bundle]))
          const read = await readIndexes(byName, problems, force === true)
          entries = read.entries
          indexFailed = read.failed
          indexUrls = read.indexUrls
          lastFetchAt = read.fetchedAt
          for (const entry of entries) listed.add(entry.name)
        } catch (error) {
          indexFailed = true
          note(problems, error)
        }
        elsewhere = bundles
          .filter(bundle => bundle.installed === true && !listed.has(bundle.name))
          .map(bundle => ({ name: bundle.name, version: bundle.version, update: bundle.update }))
        const lastFetchError = problems.length > 0
          ? problems.join('；')
          : (indexFailed ? '索引无可用响应' : null)
        if (mine !== generation || disposed) return
        emit({
          bundles,
          entries,
          elsewhere,
          indexFailed,
          indexUrls,
          lastFetchCount: entries.length,
          lastFetchAt,
          lastFetchError,
          loading: false,
          problems,
        })
      }

      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
        refresh,
        bundlesChanged: () => { void refresh() },
        sourcesChanged: () => { void refresh() },
        retry: () => { void refresh(true) },
        reset: () => { emit({ ...EMPTY }) },
        dispose: () => { disposed = true; listeners.clear() },
      }
    }

    // ================= 判据与排序（纯函数，自测直接调） =================

    const fill = (template, values) => template.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? '?'))

    const versionLabelOf = (installed, offered, mismatch, label) => {
      if (installed !== undefined && offered !== undefined && installed !== offered) {
        return mismatch === true
          ? (label === undefined
            ? `${SLOT.installed} v${installed} · ${SLOT.indexOffered} v${offered}`
            : fill(label, { a: `v${installed}`, b: `v${offered}` }))
          : `v${installed} → v${offered}`
      }
      const only = installed ?? offered
      return only === undefined ? undefined : `v${only}`
    }

    /** 状态位 / 描述段：只按第一个「｜」切，别处不判状态。 */
    const splitStatus = (sub) => {
      const raw = String(sub ?? '')
      const at = raw.indexOf(SLOT.separator)
      return at < 0
        ? { slot: raw.trim(), desc: '' }
        : { slot: raw.slice(0, at).trim(), desc: raw.slice(at + SLOT.separator.length) }
    }

    /** S0–S7。入参是已经切好状态位的卡片。 */
    const statusRank = (card) => {
      const slot = card.slot
      if (slot.includes(SLOT.incompatVersion)) return 2
      if (slot.includes(SLOT.incompatible)) return 6
      if (slot.includes(SLOT.provided)) return 7
      if (slot.startsWith(SLOT.update)) return slot.includes(SLOT.blockedKey) ? 1 : 0
      if (slot.startsWith(SLOT.installed)) {
        if (slot.includes(SLOT.latest)) return 3
        if (card.sourceCannotUpdate === true) return 4
        return 5
      }
      return 2
    }

    // G1 待处理 / G2 可安装 / G3 已安装 / G4 装不了 / G5 DSH 自带（用于顶部四筛选胶囊计数与过滤）。
    const groupOf = (rank) => rank <= 1 ? 1 : rank === 2 ? 2 : rank === 6 ? 4 : rank === 7 ? 5 : 3

    const normTitle = (title) => String(title ?? '')
      .toLowerCase()
      .replace(/^@[^/]+\//, '')
      .replace(/^dsh[-_]/, '')
      .replace(/[\s\u3000]/g, '')

    const summarize = (description, empty) => {
      const flat = String(description ?? '').replace(/\s+/g, ' ').trim()
      if (flat === '') return empty
      return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat
    }

    /**
     * 分类优先 + 索引声明序（0.2.8 新口径）：
     *   1. 主分组轴：category === 'self'（自研）在前，curated（精选插件）在后；
     *   2. 组内顺序：沿用 index.json 声明序（indexOrder），不伪造安装量、不按字母序把 yuyu-bot 埋到底部；
     *   3. OFFICIAL 不再承担排序权重。
     */
    const compareCards = (a, b) => (a.category === 'self' ? 0 : 1) - (b.category === 'self' ? 0 : 1)
      || ((a.indexOrder ?? 0) - (b.indexOrder ?? 0))
      || (a.rank - b.rank)
      || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0)

    /** 搜索匹配度打分：标题精确/前缀 > 标题包含 > 描述包含；无搜索词返回 0。 */
    const searchScore = (card, keyword) => {
      if (keyword === '') return 0
      const titleLow = String(card.title ?? '').toLowerCase()
      const pkgLow = String(card.packageName ?? '').toLowerCase()
      const descLow = String(card.indexDescription ?? '').toLowerCase()
      if (titleLow === keyword || pkgLow === keyword) return 4
      if (titleLow.startsWith(keyword) || pkgLow.startsWith(keyword)) return 3
      if (titleLow.includes(keyword) || pkgLow.includes(keyword)) return 2
      if (descLow.includes(keyword)) return 1
      return 0
    }

    /** 组内排序：无搜索词严格沿用 indexOrder；有搜索词按匹配度优先、同分按 indexOrder 稳定排序。 */
    const orderInCategory = (cards, keyword) => [...cards].sort((a, b) => {
      if (keyword !== '') {
        const diff = searchScore(b, keyword) - searchScore(a, keyword)
        if (diff !== 0) return diff
      }
      return (a.indexOrder ?? 0) - (b.indexOrder ?? 0)
    })

    const buildCards = (rows, t) => rows.map((row, idx) => {
      const { slot, desc } = splitStatus(row.sub)
      const card = { ...row, slot, desc }
      card.rank = statusRank(card)
      card.group = groupOf(card.rank)
      card.category = normalizeCategory(row.category)
      card.indexOrder = typeof row.indexOrder === 'number' ? row.indexOrder : idx
      card.official = card.category === 'self'
      card.keywords = Array.isArray(row.keywords) ? row.keywords : []
      card.isWorkbench = row.isWorkbench === true
      card.author = typeof row.author === 'string' ? row.author : ''
      card.copyright = typeof row.copyright === 'string' ? row.copyright : ''
      card.norm = normTitle(row.title)
      card.summary = summarize(row.indexDescription, t('noDesc'))
      return card
    }).sort(compareCards)

    /** 检索：标题 + 包名 + 索引描述 + 关键词标签，不区分大小写，子串匹配。 */
    const matchesKeyword = (card, keyword) => keyword === '' ? true
      : `${card.title} ${card.packageName ?? ''} ${card.indexDescription} ${(card.keywords ?? []).join(' ')}`.toLowerCase().includes(keyword)

    const confirmTargetOf = (action) => action === undefined ? undefined : {
      version: action.version,
      spec: action.spec,
      registry: action.registry,
    }

    const confirmDecision = (pending, key, action) => {
      if (pending === undefined || pending === null || pending.key !== key) return 'ask'
      const now = confirmTargetOf(action)
      if (now === undefined) return 'cancel'
      return pending.target.version === now.version
        && pending.target.spec === now.spec
        && pending.target.registry === now.registry
        ? 'submit'
        : 'cancel'
    }

    const actionOf = (entry) => entry.updatable !== undefined
      ? 'update'
      : entry.installation?.status === 'not-installed' && entry.compatible === true && entry.spec !== undefined
        ? 'install'
        : null

    const countGroups = (cards) => {
      const counts = [0, 0, 0]
      for (const card of cards) if (card.group >= 1 && card.group <= 3) counts[card.group - 1] += 1
      return counts
    }

    const buildRows = (snapshot, t) => {
      const rows = []
      for (let i = 0; i < snapshot.entries.length; i += 1) {
        const entry = snapshot.entries[i]
        const installedVersion = entry.installation.installedVersion
        const have = installedVersion ?? entry.version
        const knownMismatch = installedVersion !== undefined && entry.version !== undefined
          && installedVersion !== entry.version
          && entry.installation.status !== 'not-installed'
          && entry.installation.status !== 'update-available'
        let slot
        let badgeKey
        let badgeTone
        let hintKey
        const blockedNoReinstall = entry.blocked === 'no-channel'
          && (entry.removable === false
            || (entry.version !== undefined && entry.replaceable === false))
        const blockedUnknown = entry.blocked === 'unknown'
        if (entry.installation.status === 'not-installed') {
          if (entry.compatible === true) slot = String(entry.version ?? '')
          else if (entry.installableElsewhere === true) {
            slot = `${entry.version ?? ''} · ${SLOT.incompatVersion}`
            badgeKey = 'badgeIncompatVersion'
            badgeTone = 5
            hintKey = 'hintPickVersion'
          } else slot = `${entry.version ?? ''} · ${SLOT.incompatible}`
        } else if (entry.updatable !== undefined) {
          slot = `${SLOT.update} ${entry.updatable.version}`
        } else if (entry.installation.status === 'update-available') {
          slot = blockedNoReinstall
            ? `${SLOT.installed} ${have ?? ''} · ${SLOT.blocked}`
            : blockedUnknown
              ? `${SLOT.update} ${entry.version ?? ''} · ${SLOT.removableUnknown}`
              : `${SLOT.update} ${entry.version ?? ''} · ${SLOT.blocked}`
        } else if (entry.installation.status === 'provided') {
          slot = `${SLOT.installed} ${have ?? ''} · ${SLOT.provided}`
        } else if (knownMismatch) {
          slot = `${SLOT.installed} ${have} · ${SLOT.different}`
          badgeKey = 'badgeDifferent'
          badgeTone = 5
        } else if (installedVersion !== undefined && installedVersion === entry.version) {
          slot = `${SLOT.installed} ${have ?? ''} · ${SLOT.latest}`
        } else {
          slot = `${SLOT.installed} ${have ?? ''}`
        }
        if (badgeKey === undefined) {
          if (entry.blocked === 'registry') badgeKey = 'badgeRegistry'
          else if (entry.blocked === 'git-other') badgeKey = 'badgeGitOther'
          else if (blockedUnknown) { badgeKey = 'badgeRemovableUnknown'; badgeTone = 5 }
        }
        if (hintKey === undefined) {
          if (entry.blocked === 'registry') hintKey = 'hintRegistry'
          else if (entry.blocked === 'git-other') hintKey = 'hintGitOther'
          else if (entry.blocked === 'no-channel' && blockedNoReinstall !== true && entry.removable === true) hintKey = 'hintReinstall'
          else if (blockedUnknown) hintKey = 'hintRemovableUnknown'
        }
        const button = actionOf(entry)
        const description = entry.description ?? ''
        const category = normalizeCategory(entry.category ?? entry.metadata?.category)
        rows.push({
          key: `e-${entry.name}`,
          packageName: entry.name,
          category,
          keywords: entry.keywords ?? [],
          isWorkbench: entry.isWorkbench === true,
          author: entry.author ?? '',
          copyright: entry.copyright ?? '',
          indexOrder: typeof entry.indexOrder === 'number' ? entry.indexOrder : i,
          title: entry.title || entry.name,
          sub: description === '' ? slot : `${slot}${SLOT.separator}${description}`,
          indexDescription: description,
          versionLabel: versionLabelOf(installedVersion, entry.version, knownMismatch, t === undefined ? undefined : t('verMismatch')),
          updatableVersion: entry.updatable?.version,
          sourceCannotUpdate: blockedNoReinstall === true,
          badgeKey,
          badgeTone,
          hintKey,
          button,
          action: button === 'update'
            ? { kind: 'update', packageName: entry.name, version: entry.updatable.version, spec: entry.updatable.spec }
            : button === 'install'
              ? { kind: 'install', spec: entry.spec, registry: entry.registry, title: entry.title || entry.name, version: entry.version, exempted: entry.exempted === true }
              : undefined,
        })
      }
      // 本机自装（不在索引里的包，snapshot.elsewhere）不再混入市场卡片列表，改为底部独立折叠区只读展示。
      return rows
    }

    const emptyStateKeys = ({ indexFailed, total, visible, keyword, chipGroup }) => {
      const keys = []
      if (indexFailed === true) keys.push('index')
      if (total === 0) keys.push('all')
      if (total > 0 && visible === 0) {
        if (keyword !== '') keys.push('search')
        else if (chipGroup !== 0) keys.push('group')
      }
      return keys
    }

    // ================= 样式与响应式网格（STYLE-BASELINE-v1.md + MARKET-UI-SPEC.md） =================

    const FONT_STACK = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, sans-serif'

    const PALETTE = Object.freeze({
      blue: '#4FA9C9',
      blueDeep: '#2E7FA0',
      blueLight: '#8CC9DE',
      pink: '#F59E9E',
      title: '#1B3A4B',
      body: '#1A1D22',
      bodyMuted: 'rgba(26, 29, 34, 0.72)',
      cardBg: '#F4FAFC',
      cardHover: '#EAF6FB',
      cardBorder: '#E3EFF5',
      white: '#FFFFFF',
      warnBg: '#FFF7ED',
      warnInk: '#9A3412',
      dangerBg: '#FEF2F2',
      dangerInk: '#991B1B',
      neutralBg: '#F1F5F9',
    })

    const GRID_CSS = `
.yuyu-market {
  container-type: inline-size;
  container-name: yuyu-market;
  font-family: ${FONT_STACK};
  color: ${PALETTE.body};
  padding: 0 24px 36px;
  max-width: 1400px;
  font-size: 14px;
  line-height: 1.6;
  box-sizing: border-box;
}
.yuyu-market *, .yuyu-market *::before, .yuyu-market *::after {
  box-sizing: border-box;
}
.yuyu-market-topbar {
  position: sticky;
  top: var(--plugin-header-scroll-padding, 0px);
  z-index: 1;
  background: var(--dsw-alias-bg-base, ${PALETTE.white});
  border-bottom: 1px solid ${PALETTE.cardBorder};
  padding: 12px 24px 12px;
  margin: 0 -24px;
}
.yuyu-market-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin: 0 0 10px;
  padding: 6px 10px;
  border-radius: 8px;
  background: ${PALETTE.cardBg};
  border: 1px solid ${PALETTE.cardBorder};
  font-size: 12px;
  line-height: 1.45;
  color: ${PALETTE.title};
}
.yuyu-market-status-ver {
  font-weight: 700;
  color: ${PALETTE.blueDeep};
  white-space: nowrap;
}
.yuyu-market-status-url {
  color: ${PALETTE.bodyMuted};
  word-break: break-all;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
}
.yuyu-market-status-fetch {
  white-space: nowrap;
  color: ${PALETTE.title};
}
.yuyu-market-status-fetch.is-error {
  color: ${PALETTE.dangerInk};
  font-weight: 600;
}
.yuyu-market-status-refresh {
  margin-left: auto;
  height: 24px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid ${PALETTE.blueLight};
  background: ${PALETTE.white};
  color: ${PALETTE.blueDeep};
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.yuyu-market-status-refresh:hover {
  background: ${PALETTE.cardHover};
}
.yuyu-market-alert-danger {
  margin: 12px 0 0;
  padding: 10px 14px;
  border-radius: 10px;
  background: ${PALETTE.dangerBg};
  border: 1px solid #FCA5A5;
  color: ${PALETTE.dangerInk};
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
}
.yuyu-market-alert-retry {
  height: 28px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid #F87171;
  background: ${PALETTE.white};
  color: ${PALETTE.dangerInk};
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.yuyu-market-alert-retry:hover {
  background: #FEE2E2;
}
.yuyu-market-searchrow {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.yuyu-market-search {
  flex: 1 1 220px;
  min-width: 160px;
  height: 36px;
  border: 1px solid ${PALETTE.cardBorder};
  border-radius: 8px;
  padding: 0 12px;
  font-size: 14px;
  color: ${PALETTE.body};
  background: ${PALETTE.cardBg};
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.yuyu-market-search:focus {
  border-color: ${PALETTE.blue};
  box-shadow: 0 0 0 2px rgba(79, 169, 201, 0.24);
  background: ${PALETTE.white};
}
.yuyu-market-chips {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.yuyu-market-chip {
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid ${PALETTE.cardBorder};
  background: ${PALETTE.white};
  font-size: 12px;
  font-weight: 500;
  color: ${PALETTE.title};
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.yuyu-market-chip:hover {
  background: ${PALETTE.cardHover};
  border-color: ${PALETTE.blueLight};
}
.yuyu-market-chip.is-on {
  border-color: ${PALETTE.blue};
  background: ${PALETTE.blue};
  color: ${PALETTE.white};
}
.yuyu-market-chip.is-on:hover {
  background: ${PALETTE.blueDeep};
  border-color: ${PALETTE.blueDeep};
}
.yuyu-market-group {
  margin-top: 24px;
}
.yuyu-market-group-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.yuyu-market-group-name {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  color: ${PALETTE.title};
  letter-spacing: 0.01em;
  display: inline-flex;
  align-items: center;
}
.yuyu-market-group-count {
  margin-left: 8px;
  font-size: 12px;
  font-weight: 600;
  color: ${PALETTE.blueDeep};
  background: ${PALETTE.cardHover};
  border: 1px solid ${PALETTE.cardBorder};
  border-radius: 999px;
  padding: 1px 9px;
  font-variant-numeric: tabular-nums;
}
.yuyu-market-group-desc {
  margin: 4px 0 14px;
  font-size: 13px;
  color: ${PALETTE.bodyMuted};
}
/* 响应式方块网格：手机 1 列(<560) / 窄屏 2 列(560-839) / 中屏 3 列(840-1119) / 宽屏 4 列(>=1120) */
.yuyu-market-list,
.yuyu-market-skeleton-grid {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  align-items: stretch;
}
@media (min-width: 560px) {
  .yuyu-market-list,
  .yuyu-market-skeleton-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
  }
}
@media (min-width: 840px) {
  .yuyu-market-list,
  .yuyu-market-skeleton-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
  }
}
@media (min-width: 1120px) {
  .yuyu-market-list,
  .yuyu-market-skeleton-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 16px;
  }
}
@container yuyu-market (max-width: 559.98px) {
  .yuyu-market-list,
  .yuyu-market-skeleton-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
  }
}
@container yuyu-market (min-width: 560px) {
  .yuyu-market-list,
  .yuyu-market-skeleton-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
  }
}
@container yuyu-market (min-width: 840px) {
  .yuyu-market-list,
  .yuyu-market-skeleton-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
  }
}
@container yuyu-market (min-width: 1120px) {
  .yuyu-market-list,
  .yuyu-market-skeleton-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 16px;
  }
}
.yuyu-market-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 212px;
  border-radius: 12px;
  padding: 16px;
  background: ${PALETTE.cardBg};
  border: 1px solid ${PALETTE.cardBorder};
  transition: background-color 140ms ease, border-color 140ms ease;
}
.yuyu-market-card:hover {
  background: ${PALETTE.cardHover};
  border-color: ${PALETTE.blueLight};
}
.yuyu-market-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.yuyu-market-icon {
  width: 36px;
  height: 36px;
  flex: 0 0 36px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: ${PALETTE.white};
  border: 1px solid ${PALETTE.cardBorder};
}
.yuyu-market-icon-self {
  background: ${PALETTE.cardHover};
  border-color: ${PALETTE.blueLight};
}
.yuyu-market-cat-badge {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  flex: 0 0 auto;
}
.yuyu-market-cat-badge-self {
  background: ${PALETTE.cardHover};
  color: ${PALETTE.blueDeep};
  border: 1px solid ${PALETTE.blueLight};
}
.yuyu-market-cat-badge-curated {
  background: ${PALETTE.cardBg};
  color: rgba(26, 29, 34, 0.75);
  border: 1px solid ${PALETTE.cardBorder};
}
.yuyu-market-card-badges {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.yuyu-market-cat-badge-workbench {
  background: #ECFEFF;
  color: #0E7490;
  border: 1px solid #67E8F9;
}
.yuyu-market-title {
  margin: 12px 0 6px;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.35;
  color: ${PALETTE.title};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.yuyu-market-sum {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: ${PALETTE.body};
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: 4.65em;
  word-break: break-word;
}
.yuyu-market-hint {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.45;
  color: ${PALETTE.blueDeep};
  word-break: break-word;
}
.yuyu-market-detail {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.55;
  color: ${PALETTE.body};
  background: ${PALETTE.white};
  border: 1px solid ${PALETTE.cardBorder};
  border-radius: 8px;
  padding: 8px 10px;
  white-space: pre-wrap;
  word-break: break-word;
}
.yuyu-market-more {
  align-self: flex-start;
  margin-top: 6px;
  font-size: 12px;
  color: ${PALETTE.blueDeep};
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
}
.yuyu-market-more:hover {
  text-decoration: underline;
}
body[data-bt-skin="yuyu-ice-light"] [role="tablist"],
body[data-ds-dark-theme][data-bt-skin="yuyu-ice-light"] [role="tablist"] {
  background: #E1F2F9 !important;
  border: 1px solid #CEE3EE;
}
body[data-bt-skin="yuyu-ice-light"] [role="tablist"] [role="tab"],
body[data-ds-dark-theme][data-bt-skin="yuyu-ice-light"] [role="tablist"] [role="tab"] {
  color: #1B3A4B !important;
}
body[data-bt-skin="yuyu-ice-light"] [role="tablist"] [role="tab"][aria-selected="true"],
body[data-ds-dark-theme][data-bt-skin="yuyu-ice-light"] [role="tablist"] [role="tab"][aria-selected="true"] {
  background: #FFFFFF !important;
  color: #1B3A4B !important;
  box-shadow: 0 1px 2px rgba(27, 58, 75, 0.08);
}
.yuyu-market-credit {
  margin: 8px 0 0;
  padding: 5px 8px;
  border-radius: 6px;
  background: rgba(79, 169, 201, 0.08);
  font-size: 11.5px;
  line-height: 1.45;
  color: #2C5568;
  word-break: break-word;
}
.yuyu-market-local-only {
  margin-top: 24px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid ${PALETTE.cardBorder};
  background: ${PALETTE.cardBg};
  color: ${PALETTE.title};
}
.yuyu-market-local-only summary {
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: ${PALETTE.title};
  user-select: none;
}
.yuyu-market-local-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 8px;
}
.yuyu-market-local-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: ${PALETTE.white};
  border: 1px solid ${PALETTE.cardBorder};
  font-size: 12.5px;
}
.yuyu-market-local-name {
  font-weight: 600;
  color: ${PALETTE.title};
  word-break: break-all;
}
.yuyu-market-local-meta {
  font-size: 11.5px;
  color: ${PALETTE.bodyMuted};
  white-space: nowrap;
}
.yuyu-market-footer {
  margin-top: auto;
  padding-top: 12px;
  border-top: 1px solid ${PALETTE.cardBorder};
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.yuyu-market-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}
.yuyu-market-ver {
  font-size: 12px;
  color: ${PALETTE.bodyMuted};
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.yuyu-market-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  padding: 1px 8px;
  border-radius: 999px;
  white-space: nowrap;
}
.yuyu-market-update-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  display: inline-block;
  flex: 0 0 6px;
}
.yuyu-market-action {
  height: 30px;
  padding: 0 13px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid ${PALETTE.blue};
  background: ${PALETTE.blue};
  color: ${PALETTE.white};
  flex: 0 0 auto;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.yuyu-market-action:hover {
  background: ${PALETTE.blueDeep};
  border-color: ${PALETTE.blueDeep};
}
.yuyu-market-installed-note {
  font-size: 12px;
  color: ${PALETTE.blueDeep};
  white-space: nowrap;
}
/* 加载态 8 张骨架方卡 */
.yuyu-market-loading-wrap {
  margin-top: 20px;
}
.yuyu-market-loading-text {
  margin: 0 0 14px;
  font-size: 14px;
  color: ${PALETTE.title};
  font-weight: 600;
}
@keyframes yuyuMarketPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}
.yuyu-market-skeleton-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 212px;
  border-radius: 12px;
  padding: 16px;
  background: ${PALETTE.cardBg};
  border: 1px solid ${PALETTE.cardBorder};
  animation: yuyuMarketPulse 1.6s ease-in-out infinite;
}
.yuyu-market-skel-bar {
  background: ${PALETTE.cardHover};
  border-radius: 6px;
}
/* 空态卡片 */
.yuyu-market-state {
  margin: 24px auto 0;
  max-width: 460px;
  padding: 28px 24px;
  border: 1px solid ${PALETTE.cardBorder};
  border-radius: 12px;
  background: ${PALETTE.cardBg};
  text-align: center;
}
.yuyu-market-state-icon {
  margin: 0 auto 12px;
  width: 40px;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.yuyu-market-state-title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 700;
  color: ${PALETTE.title};
}
.yuyu-market-state-body {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  color: ${PALETTE.body};
}
.yuyu-market-state-action {
  margin-top: 16px;
  height: 34px;
  padding: 0 16px;
  font-size: 13px;
  font-weight: 600;
  border-radius: 8px;
  border: 1px solid ${PALETTE.blue};
  background: ${PALETTE.blue};
  color: ${PALETTE.white};
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.yuyu-market-state-action:hover {
  background: ${PALETTE.blueDeep};
  border-color: ${PALETTE.blueDeep};
}
.yuyu-market-install-note {
  margin: 12px 0 0;
  font-size: 12px;
  color: ${PALETTE.bodyMuted};
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.yuyu-market-install-note summary {
  cursor: pointer;
  color: ${PALETTE.bodyMuted};
  font-size: 12px;
  line-height: 1.6;
}
.yuyu-market-install-note p {
  margin: 6px 0 0;
  font-size: 12px;
  color: ${PALETTE.bodyMuted};
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.yuyu-market-problem {
  margin: 10px 0 0;
  font-size: 12px;
  color: ${PALETTE.bodyMuted};
}
.yuyu-market-live {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
@media (prefers-reduced-motion: reduce) {
  .yuyu-market-card,
  .yuyu-market-chip,
  .yuyu-market-search,
  .yuyu-market-action,
  .yuyu-market-state-action,
  .yuyu-market-skeleton-card {
    transition: none !important;
    animation: none !important;
  }
}
`

    const BADGE = {
      0: { fg: PALETTE.blueDeep, bg: PALETTE.cardHover, border: PALETTE.blueLight },
      1: { fg: PALETTE.bodyMuted, bg: PALETTE.neutralBg, border: PALETTE.cardBorder },
      2: { fg: PALETTE.blueDeep, bg: PALETTE.cardHover, border: PALETTE.cardBorder },
      3: { fg: PALETTE.blueDeep, bg: PALETTE.cardHover, border: PALETTE.cardBorder },
      4: { fg: PALETTE.bodyMuted, bg: PALETTE.neutralBg, border: PALETTE.cardBorder },
      5: { fg: PALETTE.warnInk, bg: PALETTE.warnBg, border: '#FED7AA' },
      6: { fg: PALETTE.dangerInk, bg: PALETTE.dangerBg, border: '#FECACA' },
      7: { fg: PALETTE.bodyMuted, bg: PALETTE.neutralBg, border: PALETTE.cardBorder },
    }

    // ================= 图标组件（100% 自家小蓝鱼极简几何标 / 通用几何标，零外来素材） =================

    /** 自研标：蓝白小蓝鱼极简微标（不含粉色以控全屏粉 ≤ 2 处红线）。 */
    const SelfFishIcon = () => h('svg', {
      width: 22,
      height: 22,
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': 'true',
    },
      h('path', {
        d: 'M3.5 12C5.8 7.5 10.6 6 15.2 7.8C17.2 8.6 18.8 10 20.5 12C18.8 14 17.2 15.4 15.2 16.2C10.6 18 5.8 16.5 3.5 12Z',
        fill: PALETTE.blue,
      }),
      h('path', {
        d: 'M6 12C7.8 10.2 11 9.8 14.2 10.9C15.4 11.3 16.4 12 17.2 12.8C15.5 14.3 12.6 15.2 9.4 14.6C7.8 14.3 6.7 13.3 6 12Z',
        fill: PALETTE.white,
        opacity: '0.88',
      }),
      h('path', {
        d: 'M18.6 12L21.5 9.2V14.8L18.6 12Z',
        fill: PALETTE.blueDeep,
      }),
      h('circle', { cx: 8.6, cy: 11.1, r: 1.25, fill: PALETTE.title }))

    /** 精选标：克制中性线性几何模块标。 */
    const CuratedGeoIcon = () => h('svg', {
      width: 20,
      height: 20,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: '#64748B',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
      h('rect', { x: 4, y: 4, width: 7, height: 7, rx: 1.5 }),
      h('rect', { x: 13, y: 4, width: 7, height: 7, rx: 1.5 }),
      h('rect', { x: 4, y: 13, width: 7, height: 7, rx: 1.5 }),
      h('circle', { cx: 16.5, cy: 16.5, r: 3.5 }))

    /** 空搜索态顶部线性放大镜图标（#8CC9DE）。 */
    const SearchEmptyIcon = () => h('svg', {
      width: 34,
      height: 34,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: PALETTE.blueLight,
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
      h('circle', { cx: 11, cy: 11, r: 7 }),
      h('line', { x1: 16.65, y1: 16.65, x2: 21, y2: 21 }))

    // ================= 组件 =================

    /** 状态徽章；可更新卡由外层传入 dotTone（全屏最多前 2 张为 pink，其余为 blueDeep）。 */
    const Badge = (props) => {
      const palette = BADGE[props.tone ?? props.rank] ?? BADGE[5]
      return h('span', {
        className: 'yuyu-market-badge',
        title: props.title,
        style: {
          color: palette.fg,
          background: palette.bg,
          border: `1px solid ${palette.border}`,
        },
      },
        props.dotTone === undefined
          ? null
          : h('span', {
            className: `yuyu-market-update-dot${props.dotTone === 'pink' ? ' yuyu-market-pink-dot' : ''}`,
            'aria-hidden': 'true',
            style: { background: props.dotTone === 'pink' ? PALETTE.pink : PALETTE.blueDeep },
          }),
        props.label)
    }

    /** 加载中：8 张响应列数的骨架方卡。 */
    const LoadingSkeleton = (props) => {
      const items = []
      for (let i = 0; i < 8; i += 1) {
        items.push(h('li', { key: `sk-${i}`, className: 'yuyu-market-skeleton-card', 'aria-hidden': 'true' },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            h('div', { className: 'yuyu-market-skel-bar', style: { width: 36, height: 36, borderRadius: 10 } }),
            h('div', { className: 'yuyu-market-skel-bar', style: { width: 46, height: 20, borderRadius: 999 } })),
          h('div', { className: 'yuyu-market-skel-bar', style: { width: '68%', height: 18, marginTop: 14 } }),
          h('div', { className: 'yuyu-market-skel-bar', style: { width: '100%', height: 12, marginTop: 10 } }),
          h('div', { className: 'yuyu-market-skel-bar', style: { width: '82%', height: 12, marginTop: 6 } }),
          h('div', {
            style: {
              marginTop: 'auto',
              paddingTop: 12,
              borderTop: `1px solid ${PALETTE.cardBorder}`,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            },
          },
            h('div', { className: 'yuyu-market-skel-bar', style: { width: 72, height: 14 } }),
            h('div', { className: 'yuyu-market-skel-bar', style: { width: 58, height: 28, borderRadius: 8 } }))))
      }
      return h('div', { className: 'yuyu-market-loading-wrap', role: 'status' },
        h('p', { className: 'yuyu-market-loading-text' }, props.label),
        h('ul', { className: 'yuyu-market-skeleton-grid' }, ...items))
    }

    /**
     * 一张四方形块状卡片（含 6 要素）：
     *   1. 左上 36×36 图标  2. 右上 自研/精选徽标  3. 单行截断标题
     *   4. 固定 2 行截断简介 + 展开详情  5. 底部左侧版本与状态胶囊  6. 底部右侧操作按钮/状态
     */
    const Card = (props) => {
      const { card, t, open, onToggle, updateDotTone } = props
      const isSelf = card.category === 'self'
      const canExpand = card.indexDescription !== '' && card.indexDescription !== undefined
      const isLatestInstalled = card.rank === 3 && (card.button === null || card.button === undefined)
      const isUpdatable = card.rank === 0 && card.button === 'update'
      const extraHint = card.hint !== undefined
        ? card.hint
        : (isUpdatable && card.updatableVersion !== undefined
          ? fill(t('updateAvailableHint'), { v: String(card.updatableVersion) })
          : undefined)

      return h('li', {
        className: 'yuyu-market-card',
        'data-category': card.category,
        'data-group': card.group,
        'data-rank': card.rank,
        'data-workbench': card.isWorkbench === true ? 'true' : 'false',
      },
        h('div', { className: 'yuyu-market-card-top' },
          h('div', { className: `yuyu-market-icon${isSelf ? ' yuyu-market-icon-self' : ''}` },
            isSelf ? h(SelfFishIcon) : h(CuratedGeoIcon)),
          h('div', { className: 'yuyu-market-card-badges' },
            card.isWorkbench === true
              ? h('span', { className: 'yuyu-market-cat-badge yuyu-market-cat-badge-workbench' }, t('workbenchBadge'))
              : null,
            h('span', {
              className: `yuyu-market-cat-badge ${isSelf ? 'yuyu-market-cat-badge-self' : 'yuyu-market-cat-badge-curated'}`,
            }, isSelf ? t('catBadgeSelf') : t('catBadgeCurated')))),
        h('h3', { className: 'yuyu-market-title', title: card.title }, card.title),
        open
          ? h('div', null,
            extraHint === undefined ? null : h('p', { className: 'yuyu-market-hint' }, extraHint),
            h('p', { className: 'yuyu-market-detail' }, card.indexDescription))
          : h('div', null,
            h('p', { className: 'yuyu-market-sum', title: card.indexDescription || card.summary }, card.summary),
            extraHint === undefined ? null : h('p', { className: 'yuyu-market-hint' }, extraHint)),
        canExpand
          ? h('button', {
            type: 'button',
            className: 'yuyu-market-more',
            'aria-expanded': open ? 'true' : 'false',
            onClick: onToggle,
          }, open ? t('less') : fill(t('more'), { n: card.indexDescription.length }))
          : null,
        (card.author || card.copyright)
          ? h('p', { className: 'yuyu-market-credit', 'data-market-credit': 'true' },
            card.author && card.copyright
              ? `${t('creditPrefix')}${card.author} · ${card.copyright}`
              : card.author
                ? `${t('creditPrefix')}${card.author}`
                : card.copyright)
          : null,
        h('div', { className: 'yuyu-market-footer' },
          h('div', { className: 'yuyu-market-meta' },
            card.versionLabel === undefined ? null : h('span', { className: 'yuyu-market-ver' }, card.versionLabel),
            h(Badge, {
              rank: card.rank,
              tone: card.badgeTone,
              dotTone: isUpdatable ? updateDotTone : undefined,
              title: isLatestInstalled ? t('installedLatestLabel') : undefined,
              label: t(card.badgeKey ?? `badge${card.rank}`),
            })),
          card.button !== null && card.button !== undefined
            ? h('button', {
              type: 'button',
              className: `yuyu-market-action yuyu-market-action-${card.button}`,
              onClick: card.run,
            }, t(card.button))
            : isLatestInstalled
              ? h('span', { className: 'yuyu-market-installed-note' }, t('installedLatestLabel'))
              : null))
    }

    /** 分类区块（自研 / 精选插件）：标题 + 数量 + 说明 + 四方形卡片网格。 */
    const Group = (props) => {
      const { category, label, count, desc, cards, t, openKeys, toggleCard, dotToneByKey } = props
      return h('section', { className: 'yuyu-market-group', 'data-category': category },
        h('header', { className: 'yuyu-market-group-head' },
          h('h2', { className: 'yuyu-market-group-name' }, label,
            h('span', { className: 'yuyu-market-group-count' }, String(count)))),
        h('p', { className: 'yuyu-market-group-desc' }, desc),
        h('ul', { className: 'yuyu-market-list' },
          ...cards.map(card => h(Card, {
            key: card.key,
            card,
            t,
            open: openKeys.has(card.key),
            onToggle: () => toggleCard(card.key),
            updateDotTone: dotToneByKey.get(card.key),
          }))))
    }

    /** 空态 / 错误态卡片。 */
    const StateBlock = (props) => h('div', { className: 'yuyu-market-state' },
      props.icon === undefined ? null : h('div', { className: 'yuyu-market-state-icon' }, props.icon),
      h('h3', { className: 'yuyu-market-state-title' }, props.title),
      h('p', { className: 'yuyu-market-state-body' }, props.body),
      props.action === undefined
        ? null
        : h('button', {
          type: 'button',
          className: 'yuyu-market-state-action',
          onClick: props.onAction,
        }, props.action))

    // ================= 页面 =================

    /**
     * The tab body: category sections (自研 → 精选插件) with square-block card grid,
     * sticky search bar + 4 status filter chips (全部 / 待处理 / 可安装 / 已安装).
     */
    const MarketSection = (props) => {
      const t = props.t
      const [snapshot, setSnapshot] = react.useState(() => market.getSnapshot())
      const [query, setQuery] = react.useState('')
      const [chip, setChip] = react.useState('all')
      const [openKeys, setOpenKeys] = react.useState(() => new Set())
      const [confirming, setConfirming] = react.useState(null)

      react.useEffect(() => {
        if (confirming === null) return
        const row = buildRows(market.getSnapshot(), props.t).find(item => item.key === confirming.key)
        if (row === undefined) { setConfirming(null); return }
        if (confirmDecision(confirming, confirming.key, row.action) === 'cancel') setConfirming(null)
      })

      react.useEffect(() => {
        const off = market.subscribe(() => setSnapshot(market.getSnapshot()))
        void market.refresh()
        return off
      }, [])

      const toggleCard = (key) => setOpenKeys(previous => {
        const next = new Set(previous)
        if (next.has(key)) next.delete(key); else next.add(key)
        return next
      })

      const rows = buildRows(snapshot, t).map(row => {
        const pending = confirming !== null && confirming.key === row.key
          && confirmDecision(confirming, row.key, row.action) !== 'cancel'
          ? confirming
          : null
        return {
          ...row,
          hint: pending !== null
            ? fill(t('confirmInstall'), { v: String(row.action?.version ?? '') })
            : (row.hintKey === undefined ? undefined : t(row.hintKey)),
          run: row.action === undefined
            ? undefined
            : row.action.kind === 'update'
              ? () => props.update({ packageName: row.action.packageName, version: row.action.version, spec: row.action.spec })
              : row.action.exempted === true
                ? () => {
                  const decision = confirmDecision(confirming, row.key, row.action)
                  if (decision === 'submit') {
                    setConfirming(null)
                    props.install({ spec: row.action.spec, registry: row.action.registry, title: row.action.title, version: row.action.version })
                    return
                  }
                  setConfirming({ key: row.key, target: confirmTargetOf(row.action) })
                }
                : () => props.install({ spec: row.action.spec, registry: row.action.registry, title: row.action.title, version: row.action.version }),
        }
      })

      const cards = buildCards(rows, t)
      const counts = countGroups(cards)
      const workbenchCount = cards.filter(card => card.isWorkbench === true).length
      const total = cards.length
      const keyword = query.trim().toLowerCase()
      const passes = (card) => matchesKeyword(card, keyword)
      const chipGroup = { all: 0, workbench: -1, todo: 1, install: 2, installed: 3 }[chip] ?? 0
      const visible = cards.filter(card => passes(card) && (
        chip === 'all' ? true
          : chip === 'workbench' ? card.isWorkbench === true
            : card.group === chipGroup
      ))

      // 主分组轴：metadata.category（self 自研在前、curated 精选插件在后；空组自动隐藏，不留空标题）
      const categorySpecs = [
        { category: 'self', label: t('catSelf'), desc: t('descCatSelf') },
        { category: 'curated', label: t('catCurated'), desc: t('descCatCurated') },
      ]

      // 严格控制全屏粉点数量 ≤ 2（STYLE-BASELINE-v1.md 尺子 2）：跨两组按展示顺序分配
      const dotToneByKey = new Map()
      let pinkAssigned = 0
      const orderedByCat = categorySpecs.map(spec => {
        const list = orderInCategory(visible.filter(card => card.category === spec.category), keyword)
        for (const card of list) {
          if (card.rank === 0 && card.button === 'update') {
            dotToneByKey.set(card.key, pinkAssigned < 2 ? 'pink' : 'blue')
            pinkAssigned += 1
          }
        }
        return { spec, list }
      })

      const sections = []
      for (const { spec, list } of orderedByCat) {
        if (list.length === 0) continue
        sections.push(h(Group, {
          key: `cat-${spec.category}`,
          category: spec.category,
          label: spec.label,
          count: list.length,
          desc: spec.desc,
          cards: list,
          t,
          openKeys,
          toggleCard,
          dotToneByKey,
        }))
      }

      const blocks = []
      const emptyKeys = emptyStateKeys({
        indexFailed: snapshot.indexFailed === true && snapshot.entries.length === 0,
        total,
        visible: visible.length,
        keyword,
        chipGroup,
      })
      if (emptyKeys.includes('index')) {
        blocks.push(h(StateBlock, {
          key: 's-index',
          title: t('emptyIndexTitle'),
          body: fill(t('emptyIndexBody'), { n: String(snapshot.elsewhere.length) }),
          action: t('retry'),
          onAction: () => { market.retry() },
        }))
      }
      if (!snapshot.loading && emptyKeys.includes('all')) {
        blocks.push(h(StateBlock, {
          key: 's-all',
          title: t('emptyAllTitle'),
          body: t('emptyAllBody'),
          action: t('retry'),
          onAction: () => { market.retry() },
        }))
      }
      if (emptyKeys.length > 0 && (emptyKeys.includes('search') || emptyKeys.includes('group'))) {
        if (emptyKeys.includes('search')) {
          blocks.push(h(StateBlock, {
            key: 's-search',
            icon: h(SearchEmptyIcon),
            title: fill(t('emptySearchTitle'), { q: query.trim() }),
            body: fill(t('emptySearchBodySpec'), { q: query.trim() }),
            action: t('clearSearch'),
            onAction: () => { setQuery(''); setChip('all') },
          }))
        } else {
          blocks.push(h(StateBlock, {
            key: 's-group',
            title: t('groupEmptyTitle'),
            body: t('groupEmptyBody'),
          }))
        }
      }

      const chips = [
        { id: 'all', label: fill(t('chipAll'), { n: String(total) }) },
        { id: 'workbench', label: fill(t('chipWorkbench'), { n: String(workbenchCount) }) },
        { id: 'todo', label: fill(t('chipTodo'), { n: String(counts[0]) }) },
        { id: 'install', label: fill(t('chipInstall'), { n: String(counts[1]) }) },
        { id: 'installed', label: fill(t('chipInstalled'), { n: String(counts[2]) }) },
      ]

      const indexUrlText = Array.isArray(snapshot.indexUrls) && snapshot.indexUrls.length > 0
        ? snapshot.indexUrls.join(', ')
        : t('statusIndexNone')
      const formatFetchTime = (raw) => {
        if (raw === null || raw === undefined) return ''
        const d = new Date(raw)
        if (Number.isNaN(d.getTime())) return String(raw)
        const pad = (n) => String(n).padStart(2, '0')
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
      }
      const hasFetchError = snapshot.indexFailed === true
        || (typeof snapshot.lastFetchError === 'string' && snapshot.lastFetchError !== '')
        || snapshot.problems.length > 0
      const failReason = snapshot.lastFetchError || snapshot.problems.join('；') || '索引不可达'
      const fetchStatusText = snapshot.loading
        ? t('statusFetchLoading')
        : hasFetchError
          ? fill(t('statusFetchFail'), { reason: failReason })
          : fill(t('statusFetchOk'), {
            n: String(snapshot.lastFetchCount ?? snapshot.entries.length),
            t: formatFetchTime(snapshot.lastFetchAt) || '刚刚',
          })

      return h('div', { className: 'yuyu-market' },
        h('style', { id: 'yuyu-market-grid-style' }, GRID_CSS),
        h('div', { className: 'yuyu-market-topbar' },
          h('div', { className: 'yuyu-market-status', 'data-market-status': 'true' },
            h('span', { className: 'yuyu-market-status-ver' }, fill(t('statusVersion'), { v: MARKET_VERSION })),
            h('span', { className: 'yuyu-market-status-url', title: indexUrlText }, `${t('statusIndexLabel')}：${indexUrlText}`),
            h('span', { className: `yuyu-market-status-fetch${hasFetchError ? ' is-error' : ''}` }, fetchStatusText),
            h('button', {
              type: 'button',
              className: 'yuyu-market-status-refresh',
              onClick: () => { market.retry() },
            }, t('statusRefresh'))),
          h('div', { className: 'yuyu-market-searchrow' },
            h('input', {
              className: 'yuyu-market-search',
              type: 'search',
              value: query,
              placeholder: fill(t('searchPlaceholder'), { n: String(total) }),
              'aria-label': fill(t('searchPlaceholder'), { n: String(total) }),
              onChange: event => setQuery(event.target.value),
            }),
            h('div', { className: 'yuyu-market-chips' },
              ...chips.map(item => h('button', {
                key: item.id,
                type: 'button',
                className: `yuyu-market-chip${chip === item.id ? ' is-on' : ''}`,
                'aria-pressed': chip === item.id ? 'true' : 'false',
                onClick: () => setChip(item.id),
              }, item.label)))),
          h('p', {
            className: 'yuyu-market-live',
            role: 'status',
            'aria-live': 'polite',
            'aria-atomic': 'true',
          }, fill(t('resultCount'), { n: String(visible.length) }))),
        hasFetchError && !snapshot.loading
          ? h('div', {
            className: 'yuyu-market-alert-danger',
            role: 'alert',
            'data-market-index-error': 'true',
          },
            h('span', null, fill(t('indexFailBanner'), { reason: failReason })),
            h('button', {
              type: 'button',
              className: 'yuyu-market-alert-retry',
              onClick: () => { market.retry() },
            }, t('retry')))
          : null,
        h('details', { className: 'yuyu-market-install-note' },
          h('summary', null, t('installFailureNoteShort')),
          h('p', null, t('installFailureNoteBody'))),
        snapshot.loading && total === 0
          ? h(LoadingSkeleton, { label: t('loadingIndex') })
          : null,
        ...blocks,
        ...sections,
        snapshot.elsewhere.length > 0
          ? h('details', { className: 'yuyu-market-local-only', 'data-market-local-only': 'true' },
            h('summary', null, fill(t('localOnlySummary'), { n: String(snapshot.elsewhere.length) })),
            h('ul', { className: 'yuyu-market-local-list' },
              ...snapshot.elsewhere.map(bundle => h('li', { key: `local-${bundle.name}`, className: 'yuyu-market-local-item' },
                h('span', { className: 'yuyu-market-local-name' }, bundle.name),
                h('span', { className: 'yuyu-market-local-meta' }, `${bundle.version ? `v${bundle.version} · ` : ''}${t('localOnlyTag')}`)))))
          : null,
        ...snapshot.problems.map(problem => h('p', { key: `p-${problem}`, className: 'yuyu-market-problem' }, problem)))
    }

    let market

    const inject = ['slots', 'locale', 'remote', 'remote.pluginMarket', 'remote.pluginManager']

    const apply = (ctx) => {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yuyu-market: dictionaries')
      market = createMarket(ctx)
      ctx.effect(() => () => { market.dispose() }, 'yuyu-market: market')

      ctx.effect(() => {
        const offs = [
          ctx.remote.$on('plugin-manager/changed', () => { market.bundlesChanged() }),
          ctx.remote.$on('plugin-market/changed', () => { market.sourcesChanged() }),
          ctx.on('connection/reset', () => { market.reset() }),
        ]
        return () => { for (const off of offs) off() }
      }, 'yuyu-market: host invalidations')

      const t = ctx.locale.bind(NS)
      ctx.slots.inject('plugins.tab', () => ctx.slots.register({
        name: 'plugins.tab',
        id: 'yuyu',
        label: () => t('title'),
        order: 10,
        locale: NS,
        inject: () => market,
      }, MarketSection))
    }

    exports.apply = apply
    exports.inject = inject
    exports.createMarket = createMarket
    exports.MarketSection = MarketSection
    exports.describe = describe
    exports.normalizeCategory = normalizeCategory
    exports.searchScore = searchScore
    exports.orderInCategory = orderInCategory
    exports.splitStatus = splitStatus
    exports.statusRank = statusRank
    exports.groupOf = groupOf
    exports.normTitle = normTitle
    exports.summarize = summarize
    exports.compareCards = compareCards
    exports.buildCards = buildCards
    exports.countGroups = countGroups
    exports.buildRows = buildRows
    exports.matchesKeyword = matchesKeyword
    exports.actionOf = actionOf
    exports.confirmTargetOf = confirmTargetOf
    exports.confirmDecision = confirmDecision
    exports.emptyStateKeys = emptyStateKeys
    exports.versionLabelOf = versionLabelOf
    exports.OFFICIAL = OFFICIAL
    exports.SLOT = SLOT
    exports.MARKET_VERSION = MARKET_VERSION
    return module.exports
  },
})
