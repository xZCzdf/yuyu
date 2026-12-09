import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
// Client channel: the team view the browser renders, and the POST /api/bot endpoints.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { install as installBtw } from './btw.js'
import { install as installSide } from './side.js'
import { handoffReply, questionReply, viewReply } from './parts.js'
import { groupTaskFor, releaseHumanWait } from './group-questions.js'
import { validateViewAnswer } from 'deep-view/core'
import { COLORS, EXTRA_COLORS, ROUTE } from './constants.js'

const STAGED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const STAGED_MS = 30 * 60_000

const LANGUAGES = {
  zh: 'Chinese (简体中文)',
  'zh-tw': 'Traditional Chinese (繁體中文)',
  'zh-hk': 'Traditional Chinese (繁體中文)',
  'zh-mo': 'Traditional Chinese (繁體中文)',
  'zh-hant': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  de: 'German (Deutsch)',
}
const RUN_STATS = ['sessionStats', 'tokenUsage', 'contextPressure']

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
// Programming and file system errors are DS Bot's own faults, logged with their stack;
// any other error is a refusal whose message is meant for the user.
const isInternal = error => error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
  || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))
const MEMORY_LIMIT_SCOPES = new Set(['group', 'bot', 'team'])
const MEMORY_LIMIT_MIN = 1_000
const MEMORY_LIMIT_MAX = 200_000

export function errorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  return isInternal(error) ? 'bot/internal' : 'bot/refused'
}

export function install(rt) {
  installBtw(rt)
  installSide(rt)
  const { ctx, state } = rt

  // The DSH interface language of the last browser that asked for the team.
  let uiLocale
  rt.uiLanguage = () => {
    if (uiLocale === undefined) return undefined
    const lower = uiLocale.toLowerCase()
    return LANGUAGES[lower] ?? LANGUAGES[lower.split('-')[0]] ?? uiLocale
  }

  // Photos staged by `stage-image`, kept until the message that names them is sent.
  const staged = new Map()
  const ok = value => ({ ok: true, value })
  const fail = (message, code = 'bot/error', details = {}) => ({ ok: false, error: { code, message, details } })
  // Models come from DSH, not state.json, so a provider added on the Models pages of Settings
  // changes the view without a new revision.
  const modelsKey = () => `${rt.cachedCatalog().map(entry => `${entry.ref}${entry.needsKey ? '!' : ''}${entry.reasoning ? `:${JSON.stringify(entry.reasoning)}` : ''}`).join(',')}|${rt.cachedDefault() ?? ''}`
  const view = () => ({
    revision: state.revision,
    workspaceId: state.workspaceId ?? null,
    // `mainBotId` is the first Main Bot, which the sidebar shows as its tile.
    mainBotId: state.mainBotIds[0] ?? null,
    mainBotIds: state.mainBotIds,
    // `sessionId` is the Bot's current own-chat part; `parts` its earlier ones.
    // `waiting`: the Bot holds its greeting until the user picks its model or fixes
    // what failed it. `blocked`: the facts of a failure only the user can fix (turns.js).
    bots: Object.values(state.bots).map((rawBot) => {
      const { segments, kickoff, tasks: _rawTasks, ...bot } = rawBot
      const tail = rt.chatTail(rt.chatOf(rawBot.id))
      return {
        ...bot,
        sessionId: rt.chatOf(rawBot.id),
        parts: (segments ?? []).map(segment => segment.sessionId),
        tasks: rt.taskViewOf?.(rawBot) ?? [],
        ...(kickoff ? { waiting: true } : {}),
        // `engine` is the Bot's local-agent route, present only on abots.
        ...(rt.localAgentBadge?.(rawBot.model ?? rawBot.appliedModel) !== undefined ? { engine: rt.localAgentBadge(rawBot.model ?? rawBot.appliedModel) } : {}),
        ...(tail ? { lastAt: tail.lastAt, preview: tail.preview } : {}),
      }
    }),
    // `sessionId` is the group's own Session's current part, `ownParts` its earlier
    // ones; `parts` the members' hidden group Sessions and their earlier segments,
    // for usage.
    rooms: Object.values(state.rooms).map(({ log, seen, paused, sessions, segments, parts: ownParts, ...room }) => {
      const parts = [...Object.values(sessions ?? {}), ...Object.values(segments ?? {}).flat().map(segment => segment.sessionId), ...(ownParts ?? []).map(segment => segment.sessionId)]
      const last = (log ?? []).filter(line => line.kind === undefined).at(-1)
      return { ...room, sessionId: rt.sessionOfRoom(room), ownParts: (ownParts ?? []).map(segment => segment.sessionId), parts, ...(last ? { lastAt: last.time, preview: last.who === 'User' ? last.text : `${last.who}：${last.text}` } : {}) }
    }),
    // Deleted private Bots whose folder, memory and chats stay closed to the others.
    privateArchives: rt.archivesView(),
    exchangeTurns: state.exchangeTurns,
    questions: Object.fromEntries(Object.entries(state.questions).filter(([sessionId, question]) =>
      question.room_id === undefined || question.status !== 'pending' || groupTaskFor(rt, sessionId, question) !== undefined)),
    views: state.views ?? {},
    closedCards: state.closedCards ?? {},
    // Aside answers of each Bot's current part, newest first. Not part of the
    // model-visible history; earlier parts send their cards on their own pages.
    btwCards: rt.btwView?.() ?? {},
    // Browser holds (handoffs and takeovers) per Bot, so the phone can show
    // the same cards the desktop toolbar shows.
    browserHolds: rt.browserChannel?.holdSnapshot?.() ?? {},
    // Each Bot's side chats, in creation order. The answers never join the
    // model-visible history; the side panel reads them here.
    sideChats: rt.sideView?.() ?? {},
    // The team's DSH Agent (at most one): plain dsh Sessions, not Bots.
    agents: Object.values(state.agents),
    // Sidebar sections that group Bots, group chats and the DSH Agent by workflow.
    sections: state.sections ?? [],
    // Key names and who may use them; values never leave the host.
    secrets: rt.secretsView(),
    capabilities: rt.capabilityLibraryView(),
    secretRequests: state.secretRequests ?? {},
    connectorRequests: state.connectorRequests ?? {},
    mailRequests: state.mailRequests ?? {},
    colors: [...COLORS, ...EXTRA_COLORS],
    models: rt.cachedCatalog(),
    defaultModel: rt.cachedDefault() ?? null,
    permissions: rt.permissionCatalog?.() ?? null,
    modelsKey: modelsKey(),
    prefs: state.prefs,
    // Whether a Desktop window should serve Bot browser reads (see browser.js).
    browser: rt.browserEnabled,
    // False when config.memory turns memory off: no Memory row or panel.
    memory: rt.memoryEnabled !== false,
    // Set while another dsh host holds the team (store.js): why this one cannot change it.
    readOnly: rt.readOnly() ?? null,
    // IM connections (settings → IM): one per chat-app bot the user added.
    im: rt.imView?.() ?? { connections: [], platforms: [] },
    // The computer-use switch, the provider it mounts, and each Bot's level and app grants.
    computer: rt.computerView?.() ?? { enabled: false },
  })
  // What changes without a new revision, sent with every state answer. `learning`:
  // each Bot's pending skill proposals; `learningSettled`: the answered ones of its
  // current chat part. `memoryNews`:
  // per Bot or group chat, its latest memory change; `memoryReviews`: memory reviews waiting or
  // running; `work`: per Bot, the turn it runs and its tool; per group, the members whose
  // turn there runs; the approvals waiting; per Bot, who it waits for to hand back work;
  // and per Session, when its running turn began.
  const live = () => ({
    activity: rt.activityView(),
    work: { bots: rt.workView(), rooms: rt.roomWorkView(), approvals: rt.approvalsView(), waiting: rt.waitingView?.() ?? {}, turns: rt.turnsView?.() ?? {}, steered: rt.steeredView?.() ?? {}, endStates: rt.endStatesView?.() ?? {}, continuations: rt.continuationsView?.() ?? {}, offloads: rt.offloadsView?.() ?? {} },
    memoryNews: rt.memoryNews(),
    memoryReviews: rt.memoryReviews(),
    learning: rt.learningView(),
    learningSettled: rt.learningSettledView(),
    connectors: rt.connectorsView(),
    capabilityStatuses: rt.capabilityStatusesView(),
    phone: rt.phoneView(),
    mcp: rt.mcpView(),
    imStatus: rt.imStatusView?.() ?? {},
    imVia: rt.imViaView?.() ?? {},
    // Computer use live state: per-Bot control, leases, pending app cards and holds.
    // Named apart from the state view's `computer`: the live answer merges into the
    // same object and would wipe its `enabled` and `provider` fields.
    computerLive: rt.computerLive?.() ?? {},
  })
  // The live fields' sources are spread across the host with no single change
  // counter, so the serialized answer itself is the detector: a poll whose `live`
  // still names it gets only the key back, not the fields again. The key carries
  // a per-run prefix: a window can outlive the host, and a counter that restarts
  // at 1 would let its stale key name a different answer.
  const liveRun = randomUUID()
  let liveSeq = 0
  let liveCache = null
  const liveAnswer = () => {
    const value = live()
    const json = JSON.stringify(value)
    if (liveCache?.json === json) return liveCache
    return liveCache = { key: `${liveRun}:${++liveSeq}`, value, json }
  }
  // What a host that only reads the team may still answer.
  // Updates change the dsh profile, not the team, so a reading host may run them too.
  const READS = new Set(['state', 'models', 'efforts', 'providers', 'provider-models', 'earlier', 'chat', 'run-stats', 'room-progress', 'group-rows', 'exchange', 'exchange-text', 'file-text', 'offload-text', 'right-panel-status', 'usage', 'schedules', 'memory-view', 'browser-wait', 'browser-result', 'diagnostics', 'diagnostics-log', 'diagnostics-clear', 'update-check', 'update-install', 'dsh-update-install', 'repo-stars', 'approval-answer', 'thinking', 'avatar-library', 'computer-system-status', 'computer-shot', 'local-agents', 'local-agent-models', 'browser-frame', 'hello', 'notices', 'avatar', 'room-chat', 'usage-summary', 'image', 'deepseek-services', 'deepseek-synthesize'])

  async function setPrefs(body) {
    const LEGACY_THEMES = { default: 'yuyuIce', 'yuyu-ice-light': 'yuyuIce', 'yuyu-ice-dark': 'yuyuIce' }
    if (body.theme !== undefined) {
      if (typeof body.theme !== 'string' || !/^[a-z][\w-]{0,31}$/.test(body.theme)) throw invalid('Unknown theme')
      state.prefs.theme = LEGACY_THEMES[body.theme] ?? body.theme
      delete state.prefs.interfaceTheme
    }
    if (body.interfaceTheme !== undefined) {
      if (body.theme === undefined && !state.prefs.theme && LEGACY_THEMES[body.interfaceTheme]) {
        state.prefs.theme = LEGACY_THEMES[body.interfaceTheme]
      }
      delete state.prefs.interfaceTheme
    }
    if (body.accent !== undefined) {
      if (body.accent === null || body.accent === '') delete state.prefs.accent
      else if (/^#[0-9a-f]{6}$/i.test(body.accent)) state.prefs.accent = body.accent
      else throw invalid('Accent must be a #rrggbb color')
    }
    if (body.motion !== undefined) {
      if (body.motion === null || body.motion === 'normal') delete state.prefs.motion
      else if (body.motion === 'quiet' || body.motion === 'lively') state.prefs.motion = body.motion
      else throw invalid('Motion must be quiet, normal or lively')
    }
    if (body.layout !== undefined) {
      if (body.layout === null || body.layout === 'bubble') delete state.prefs.layout
      else if (body.layout === 'flat') state.prefs.layout = body.layout
      else throw invalid('Layout must be bubble or flat')
    }
    if (body.width !== undefined) {
      if (body.width === null || body.width === 80) delete state.prefs.width
      else if (Number.isInteger(body.width) && body.width >= 50 && body.width <= 100) state.prefs.width = body.width
      else throw invalid('Width must be a whole percent from 50 to 100')
    }
    if (body.flatWidth !== undefined) {
      if (body.flatWidth === null || body.flatWidth === 100) delete state.prefs.flatWidth
      else if (Number.isInteger(body.flatWidth) && body.flatWidth >= 50 && body.flatWidth <= 100) state.prefs.flatWidth = body.flatWidth
      else throw invalid('Flat text width must be a whole percent from 50 to 100')
    }
    if (body.defaultBotModel !== undefined) {
      // The model new Bots start on when a create names none. It resolves now, so the
      // saved ref is one the catalog served at save time; a create still re-checks it.
      if (body.defaultBotModel === null || body.defaultBotModel === '') delete state.prefs.defaultBotModel
      else if (rt.isLocalAgentRef?.(body.defaultBotModel) === true) throw invalid('A local agent cannot be the default model: a new Bot chooses to run on one when it is created')
      else state.prefs.defaultBotModel = await rt.resolveModel(body.defaultBotModel)
    }
    if (body.thinking !== undefined) {
      // A value this version does not know is ignored, not refused: the toggle
      // may grow more states later.
      if (body.thinking === true) state.prefs.thinking = true
      else if (body.thinking === false || body.thinking === null) delete state.prefs.thinking
    }
    if (body.enterToSend !== undefined) {
      if (body.enterToSend === false) state.prefs.enterToSend = false
      else if (body.enterToSend === true || body.enterToSend === null) delete state.prefs.enterToSend
    }
    if (body.memoryAutoRecall !== undefined) {
      if (body.memoryAutoRecall === false) state.prefs.memoryAutoRecall = false
      else delete state.prefs.memoryAutoRecall
    }
    if (body.memoryLimits !== undefined) {
      const sizes = Object.entries(body.memoryLimits ?? {}).filter(([scope, size]) => MEMORY_LIMIT_SCOPES.has(scope) && Number.isInteger(size) && size >= MEMORY_LIMIT_MIN && size <= MEMORY_LIMIT_MAX)
      if (sizes.length === 0) delete state.prefs.memoryLimits
      else state.prefs.memoryLimits = { ...state.prefs.memoryLimits, ...Object.fromEntries(sizes) }
    }
    return rt.save()
  }

  const handle = async (endpoint, payload, signal) => {
    try {
      const body = payload ?? {}
      await rt.refresh()
      const readOnly = rt.readOnly()
      if (readOnly !== undefined && !READS.has(endpoint)) return fail(readOnly, 'bot/read-only')
      switch (endpoint) {
        case 'state': {
          if (typeof body.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)) uiLocale = body.locale
          if (readOnly === undefined) await rt.bootstrap()
          await rt.catalog()
          await rt.loadSecrets()
          const answer = liveAnswer()
          if (body.since === state.revision && (body.models === undefined || body.models === modelsKey())) {
            if (body.live === answer.key) return ok({ revision: state.revision, unchanged: true, liveKey: answer.key })
            return ok({ revision: state.revision, unchanged: true, liveKey: answer.key, ...answer.value })
          }
          // A phone asks for photos by reference and fetches each once (`avatar`).
          const out = { ...view(), liveKey: answer.key, ...answer.value }
          return ok(body.avatars === 'ref' ? rt.slimAvatars(out) : out)
        }
        case 'models':
          await rt.catalog({ fresh: true })
          return ok({ modelsKey: modelsKey() })
        case 'efforts':
          return ok(await rt.reasoningOf(String(body.ref ?? '')) ?? { efforts: [] })
        // A Turn's exact thinking time, from the timed stream in its events; `ms`
        // omitted when the stream carries no reasoning records.
        case 'thinking': {
          const sessionId = String(body.sessionId ?? '')
          const turn = Number(body.turn)
          if (!Number.isFinite(turn) || rt.selfOf(sessionId) === undefined) return ok(null)
          await rt.load()
          const ms = await rt.thinkingOf(sessionId, turn)
          return ok(ms === undefined ? {} : { ms })
        }
        // Model providers and their keys, for a window without DSH's own Models page.
        case 'providers':
          return ok(await rt.providersView())
        case 'provider-key':
          if (body.value === null) await rt.clearProviderKey(String(body.provider ?? ''))
          else await rt.setProviderKey(String(body.provider ?? ''), body.value)
          return ok(await rt.providersView())
        case 'provider-add':
          return ok(await rt.addProvider(body))
        case 'provider-models':
          return ok(await rt.discoverModels(body))
        case 'provider-remove':
          return ok(await rt.removeProvider(String(body.provider ?? '')))
        case 'duplicate-bot':
          await rt.load()
          return ok(await rt.duplicateBot(body.id))
        case 'set-prefs':
          await rt.load()
          await setPrefs(body)
          return ok(state.prefs)
        case 'exchange': {
          await rt.load()
          return ok(rt.exchangesOf(body.a, body.b))
        }
        case 'exchange-text': {
          await rt.load()
          const entry = (body.a !== undefined && body.b !== undefined ? rt.exchangeOf(body.id, body.a, body.b) : undefined)
            ?? state.exchanges.find(item => item.id === body.id)
          if (entry === undefined) return fail('This message is no longer kept', 'bot/stale')
          return ok(await rt.exchangeText(entry))
        }
        // A long Bot post's file (attachLong), for the group chat's "Show all".
        case 'file-text': {
          if (typeof body.file?.attachmentId !== 'string') return fail('No file named', 'bot/invalid')
          const read = await rt.fileText(body.file)
          return read === undefined ? fail('This file cannot be read here', 'bot/unavailable') : ok(read)
        }
        // Read full text of an offloaded long reply inside the sandboxed offload root.
        case 'offload-text': {
          const targetPath = String(body.path ?? '')
          if (!targetPath) return fail('No offload path named', 'bot/invalid')
          const read = rt.readOffloadedReply?.({ filePath: targetPath })
          if (!read || read.ok !== true) return fail(read?.errorMessage ?? 'Offload file unavailable', 'bot/unavailable')
          return ok({ path: read.path, text: read.text, bytes: read.bytes, lf: read.lf, sha256: read.sha256 })
        }
        case 'right-panel-status': {
          const liveDsh = process.env.YUYU_LIVE_DSH_HOME || rt.dshHome || path.join(os.homedir(), '.dsh')
          const sampledAt = new Date().toISOString()
          // 1) MEP status.json
          let mepStatus = { notRun: 'NOT_RUN: 缺 mep/bots/lead/status.json' }
          const mepPath = path.join(liveDsh, 'mep', 'bots', 'lead', 'status.json')
          try {
            if (fs.existsSync(mepPath)) {
              const raw = JSON.parse(fs.readFileSync(mepPath, 'utf8'))
              if (raw && (raw.alive !== undefined || raw.revision !== undefined)) {
                mepStatus = {
                  source: mepPath,
                  alive: raw.alive ?? null,
                  revision: raw.revision ?? null,
                  state: raw.state ?? null,
                  order: raw.order ?? null,
                  raw,
                }
              } else {
                mepStatus = { notRun: 'NOT_RUN: 缺 alive/revision 字段' }
              }
            }
          } catch (err) {
            mepStatus = { notRun: `NOT_RUN: 读 MEP 失败 (${err?.code || 'ERR'})` }
          }
          // 2) Active tasks from live state.json (cross-room global summary, up to 3)
          let activeTasks = { notRun: 'NOT_RUN: 缺 bot/state.json', items: [] }
          const statePath = path.join(liveDsh, 'bot', 'state.json')
          try {
            if (fs.existsSync(statePath)) {
              const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
              const list = []
              for (const r of Object.values(st?.rooms || {})) {
                if (r?.goal && r.goal.status === 'active') {
                  list.push({
                    kind: 'goal',
                    room: String(r.name || ''),
                    title: String(r.goal.title || ''),
                    status: 'active',
                    updatedAt: Number(r.goal.updatedAt || r.goal.createdAt || 0),
                  })
                }
                const rTasks = Array.isArray(r?.tasks) ? r.tasks : Object.values(r?.tasks || {})
                for (const t of rTasks) {
                  if (t && t.status && t.status !== 'completed' && t.status !== 'cancelled' && t.status !== 'done') {
                    list.push({
                      kind: 'task',
                      id: String(t.id || ''),
                      room: String(r.name || ''),
                      title: String(t.goal || t.id || ''),
                      status: String(t.status),
                      updatedAt: Number(t.updatedAt || t.createdAt || 0),
                    })
                  }
                }
              }
              list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
              activeTasks = list.length > 0
                ? { source: statePath, total: list.length, items: list.slice(0, 3) }
                : { source: statePath, notRun: 'NOT_RUN: 当前无在跑任务', items: [] }
            }
          } catch (err) {
            activeTasks = { notRun: `NOT_RUN: 读 state.json 失败 (${err?.code || 'ERR'})`, items: [] }
          }
          // 3) Latest 3 AOCI entries from AOCI/CURRENT.md
          let aociReceipts = { notRun: 'NOT_RUN: 缺 AOCI/CURRENT.md', items: [] }
          const aociPath = path.join(liveDsh, 'AOCI', 'CURRENT.md')
          try {
            if (fs.existsSync(aociPath)) {
              const stat = fs.statSync(aociPath)
              const readLen = Math.min(stat.size, 262144)
              const fd = fs.openSync(aociPath, 'r')
              const buf = Buffer.alloc(readLen)
              fs.readSync(fd, buf, 0, readLen, stat.size - readLen)
              fs.closeSync(fd)
              const tail = buf.toString('utf8')
              const shanghaiFmt = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Asia/Shanghai',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hourCycle: 'h23',
              })
              const toShanghaiParts = (d) => {
                const map = Object.fromEntries(shanghaiFmt.formatToParts(d).map(p => [p.type, p.value]))
                return { date: `${map.year}-${map.month}-${map.day}`, hm: `${map.hour}:${map.minute}` }
              }
              const mtimeLocal = toShanghaiParts(stat.mtime)
              const isoRe = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g
              const matches = [...tail.matchAll(/^##\s+(AOCI-[A-Z0-9-]+)(?:\s*[｜|]\s*(.+))?$/gm)]
              const lastThree = matches.slice(-3).reverse().map((m) => {
                const id = m[1].trim()
                const title = (m[2] || '').trim()
                const nextHeading = tail.indexOf('\n## ', m.index + 3)
                const block = nextHeading > 0 ? tail.slice(m.index, nextHeading) : tail.slice(m.index)
                const dm = id.match(/(\d{4})(\d{2})(\d{2})/)
                const idDate = dm ? `${dm[1]}-${dm[2]}-${dm[3]}` : mtimeLocal.date
                let timeStr = null
                let timeSource = 'id-date'
                // 1) Explicit ISO-8601 timestamps converted to Asia/Shanghai (same day as entry ID)
                for (const isoMatch of block.matchAll(isoRe)) {
                  const parsed = new Date(isoMatch[0])
                  if (!Number.isNaN(parsed.getTime())) {
                    const local = toShanghaiParts(parsed)
                    if (local.date === idDate) {
                      timeStr = `${local.date} ${local.hm}`
                      timeSource = 'entry-iso'
                      break
                    }
                  }
                }
                // Scrub all ISO strings before local time regexes so T09:07:57Z never leaks :07:57
                const scrubbed = block.replace(isoRe, ' ')
                // 2) Explicit local YYYY-MM-DD HH:MM(:SS)
                if (!timeStr) {
                  const ldt = scrubbed.match(/(\d{4}-\d{2}-\d{2})\s+([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?/)
                  if (ldt && ldt[1] === idDate) {
                    timeStr = `${ldt[1]} ${ldt[2]}:${ldt[3]}`
                    timeSource = 'entry-local-dt'
                  }
                }
                // 3) Standalone local HH:MM(:SS) (excludes code line refs like file.js:216 and fuzzy 15:5x)
                if (!timeStr) {
                  const ltm = scrubbed.match(/(?<![A-Za-z0-9:./-])([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?(?![0-9A-Za-z])/)
                  if (ltm) {
                    timeStr = `${idDate} ${ltm[1]}:${ltm[2]}`
                    timeSource = 'entry-local-hm'
                  }
                }
                // 4) Fallback: Asia/Shanghai ledger file mtime if same day as entry ID, else entry ID date
                if (!timeStr) {
                  if (idDate === mtimeLocal.date) {
                    timeStr = `${mtimeLocal.date} ${mtimeLocal.hm}`
                    timeSource = 'mtime'
                  } else {
                    timeStr = idDate
                    timeSource = 'id-date'
                  }
                }
                return { id, title, time: timeStr, timeSource }
              })
              aociReceipts = lastThree.length > 0
                ? { source: aociPath, bytes: stat.size, mtime: stat.mtime.toISOString(), items: lastThree }
                : { source: aociPath, notRun: 'NOT_RUN: AOCI/CURRENT.md 无条目', items: [] }
            }
          } catch (err) {
            aociReceipts = { notRun: `NOT_RUN: 读 AOCI 失败 (${err?.code || 'ERR'})`, items: [] }
          }
          return ok({ sampledAt, mepStatus, activeTasks, aociReceipts })
        }
        case 'earlier':
          await rt.load()
          return ok(await rt.earlierPage(String(body.sessionId ?? ''), body.cursor ?? undefined))
        case 'chat':
          await rt.load()
          return ok(await rt.chatPage(String(body.botId ?? ''), body.cursor ?? undefined, body.steps === true))
        // DSH's own whole-log figures for the current part of a Bot's chat, the ones its
        // status bar shows; a window without that bar shows them in the Bot's details.
        case 'run-stats': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          const projections = ctx.get?.('sessionProjections')
          if (projections === undefined) return ok(null)
          const agent = await rt.resolveAgent(rt.chatOf(bot.id))
          return ok(projections.snapshot(agent.session, RUN_STATS).values)
        }
        case 'usage':
          await rt.load()
          return ok(await rt.usageView({ timeZone: typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined }))
        case 'room-progress': {
          // Any part id of the group's own Session means the group itself.
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          return ok([...rt.roomProgress.entries()].filter(([, entry]) => entry.roomId === (room?.id ?? body.roomId)).map(([callId, entry]) => ({ callId, replies: rt.groupRows(entry.roomId, entry.from), speaking: entry.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id) })))
        }
        // The rows a settled round of a group chat shows, from its book.
        case 'group-rows': {
          await rt.load()
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          const from = Number(body.from)
          const to = body.to === undefined ? undefined : Number(body.to)
          if (room === undefined || !Number.isInteger(from) || (to !== undefined && !Number.isInteger(to))) return ok({ rows: [], open: false, speaking: [] })
          const view = rt.groupRowsView(room.id, from, to, typeof body.anchor === 'string' ? body.anchor : undefined, body.evidence === true && from === to)
          // The newest call's rows grow while the group works; who is answering shows under them.
          const active = view.open && rt.roomActive(room.id)
          const speaking = active ? [...rt.roomProgress.values()].filter(round => round.roomId === room.id).flatMap(round => round.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id)) : []
          return ok({ ...view, active, speaking })
        }
        case 'create-bot': {
          await rt.bootstrap()
          const bot = await rt.createBot({ name: body.name, role: body.role, color: body.color, instructions: body.instructions, brief: body.brief, avatar: body.avatar, avatarSlot: body.avatarSlot, model: body.model, effort: body.effort, workDir: body.workDir, section: body.section, sectionId: body.sectionId })
          return ok(bot)
        }
        case 'update-bot':
          await rt.load()
          return ok(await rt.updateBot(body.id, body))
        // Give up one wait for a hand-off that will not come back: only that sub-work
        // closes, with an explicit result for the work above it.
        case 'abandon-work':
          await rt.load()
          if (rt.abandonWork?.(String(body.id ?? '')) !== true) return fail('That wait is no longer open', 'bot/stale')
          return ok(true)
        // The repair card's Retry, once the user fixed what failed the Bot's turn.
        case 'resume': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          await rt.resumeBot(bot)
          return ok(true)
        }
        case 'stop-auto-continue': {
          const sid = String(body.sessionId ?? '')
          if (!sid) return fail('No session named', 'bot/invalid')
          rt.haltAutoContinue?.(sid)
          return ok(true)
        }
        // The avatar library: photos the user imported once, kept beside the team.
        case 'avatar-library':
          await rt.load()
          return ok(await rt.avatarLibraryView({ offset: body.offset, limit: body.limit }))
        case 'avatar-import':
          await rt.load()
          return ok(await rt.avatarLibraryImport(Array.isArray(body.items) ? body.items : []))
        case 'avatar-delete':
          await rt.load()
          return ok(await rt.avatarLibraryDelete(String(body.id ?? '')))
        case 'delete-bot':
          await rt.load()
          await rt.deleteBot(body.id)
          return ok(view())
        case 'private-release':
          await rt.load()
          await rt.releaseArchive(String(body.id ?? ''))
          return ok(view())
        case 'set-main':
          await rt.load()
          await rt.setMain(body.id, body.main !== false, {
            primary: body.primary === true,
            replace: typeof body.replace === 'string' ? body.replace : undefined,
          })
          return ok(view())
        case 'create-room': {
          await rt.load()
          const room = await rt.createRoom({ members: Array.isArray(body.members) ? body.members : [], name: body.name, section: body.section, sectionId: body.sectionId, ...(typeof body.admin === 'string' ? { admin: body.admin } : {}) })
          if (body.greet === true) await rt.greetRoom(room.id).catch(error => rt.warn('yuyu-bot: greeting in %s failed: %s', room.name, error))
          return ok(room)
        }
        case 'update-room': {
          await rt.load()
          const { room, changes } = await rt.updateRoom(body.id, {
            name: body.name,
            notice: body.notice,
            mode: body.mode,
            admin: body.admin,
            members: Array.isArray(body.members) ? body.members : undefined,
            add: Array.isArray(body.add) ? body.add : undefined,
            remove: Array.isArray(body.remove) ? body.remove : undefined,
            workDir: body.workDir,
            permission: body.permission,
            section: body.section,
            sectionId: body.sectionId,
          })
          return ok({ room: view().rooms.find(entry => entry.id === room.id), changes })
        }
        case 'folders':
        case 'folder-pick':
        case 'folder-list':
          await rt.load()
          return ok(await rt.folderEndpoint(endpoint, body, signal))
        case 'team-workspace':
          await rt.load()
          return ok({ team: await rt.setTeamWorkspace(String(body.path ?? '')) })
        case 'add-agent':
          await rt.load()
          return ok(await rt.addAgent())
        case 'agent-session':
          await rt.load()
          return ok({ sessionId: await rt.createAgentSession(body.agentId, body.workspaceId) })
        case 'agent-adopt':
          await rt.load()
          return ok({ sessionId: await rt.adoptAgentSession(body.agentId, body.sessionId) })
        case 'agent-archive':
          await rt.load()
          await rt.archiveAgentSession(body.agentId, body.sessionId)
          return ok(true)
        case 'agent-rename':
          await rt.load()
          await rt.renameAgentSession(body.agentId, body.sessionId, body.title)
          return ok(true)
        case 'remove-agent':
          await rt.load()
          await rt.removeAgent(body.agentId)
          return ok(view())
        case 'set-flags':
          await rt.load()
          return ok(await rt.setFlags(body.id, body))
        case 'section-save':
          await rt.load()
          return ok(await rt.saveSection(body))
        case 'section-order':
          await rt.load()
          await rt.reorderSections(body.ids)
          return ok(view())
        case 'section-delete':
          await rt.load()
          await rt.deleteSection(body.id)
          return ok(view())
        case 'delete-room':
          await rt.load()
          await rt.deleteRoom(body.id)
          return ok(view())
        case 'approval-answer':
          await rt.answerApproval(body.id, body.choice)
          return ok(true)
        // A stop that fails partway still parks the goal, or it wakes the admin again.
        case 'stop-member-work':
          try {
            return ok(await rt.stopMemberWork(String(body.roomId ?? ''), String(body.botId ?? '')))
          } finally {
            rt.goalUserStopped?.(String(body.roomId ?? ''))
          }
        case 'stop-room-work':
          try {
            return ok(await rt.stopRoomWork(String(body.roomId ?? '')))
          } finally {
            rt.goalUserStopped?.(String(body.roomId ?? ''))
          }
        case 'goal-draft': {
          await rt.load()
          const result = await rt.goalDraft(String(body.roomId ?? ''), body.text)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(view())
        }
        case 'goal-control': {
          await rt.load()
          const result = await rt.goalControl(String(body.roomId ?? ''), body)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(view())
        }
        case 'continue-group-task':
          await rt.load()
          await rt.continueGroupTask(body.roomId, body.taskId)
          return ok(view())
        case 'stop-chat':
          return ok(await rt.stopChat(String(body.botId ?? '')))
        case 'dismiss-question':
          await rt.load()
          if (rt.own(state.questions, body.sessionId) !== undefined) {
            const question = state.questions[body.sessionId]
            if ((question.room_id !== undefined || body.questionId !== undefined) && question.id !== body.questionId) {
              return fail('This question is no longer open', 'bot/stale')
            }
            rt.closeCard(body.sessionId, question, 'dismissed')
            if (question.room_id !== undefined) {
              if (question.status === 'pending') {
                question.status = 'cancelled'
                releaseHumanWait(rt, body.sessionId, question)
              }
            } else delete state.questions[body.sessionId]
            await rt.save()
          }
          return ok(true)
        case 'dismiss-view':
          await rt.load()
          if (rt.own(state.views, body.sessionId) !== undefined) {
            rt.closeCard(body.sessionId, state.views[body.sessionId], 'dismissed')
            delete state.views[body.sessionId]
            await rt.save()
          }
          return ok(true)
        case 'secret-set':
        case 'secret-allow':
        case 'secret-cancel':
        case 'secret-update':
        case 'secret-delete':
          await rt.load()
          return ok(await rt.secretEndpoint(endpoint, body))
        case 'connector-connect':
        case 'connector-disconnect':
        case 'connector-retry':
        case 'connector-sign-in-code':
        case 'connector-cancel':
        case 'connector-client':
        case 'connector-set':
        case 'connector-add':
        case 'connector-remove':
        case 'connector-import-scan':
        case 'connector-import':
        case 'connector-request-cancel':
        case 'mail-account-add':
        case 'mail-account-remove':
        case 'mail-rule-set':
        case 'mail-send-answer':
        case 'mail-sign-in-code':
          await rt.load()
          return ok(await rt.connectorEndpoint(endpoint, body))
        case 'phone-set':
        case 'phone-pair':
        case 'phone-pair-cancel':
        case 'phone-remove':
          return ok(await rt.phoneEndpoint(endpoint, body))
        case 'mcp-set':
        case 'mcp-client-add':
        case 'mcp-client-update':
        case 'mcp-client-remove':
          await rt.load()
          return ok(await rt.mcpEndpoint(endpoint, body))
        case 'capability-save':
        case 'capability-delete':
        case 'capability-approve':
        case 'bot-capability':
          await rt.load()
          return ok(await rt.capabilityEndpoint(endpoint, body))
        case 'schedules':
        case 'schedule-create':
        case 'schedule-delete':
          await rt.load()
          return ok(await rt.scheduleEndpoint(endpoint, body))
        case 'memory-view':
        case 'memory-ask':
        case 'memory-pin':
        case 'memory-tidy-undo':
        case 'memory-layer':
        case 'memory-move':
        case 'memory-forget':
        case 'memory-history':
        case 'memory-restore':
          await rt.load()
          return ok(await rt.memoryEndpoint(endpoint, body))
        case 'learning-answer':
          await rt.load()
          return ok(await rt.learningEndpoint(endpoint, body))
        // The mobile API (mobile.js).
        case 'hello':
        case 'notices':
        case 'avatar':
        case 'room-chat':
        case 'image':
        case 'usage-summary':
        case 'memory-edit':
        case 'memory-add':
          await rt.load()
          return ok(await rt.mobileEndpoint(endpoint, body))
        case 'answer-question': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          return ok(await rt.answerQuestion(body.sessionId, body.questionId, body.answer))
        }
        case 'view-reply': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          const past = rt.pastOwners.get(body.sessionId)
          const sessionId = rt.botOf(body.sessionId) ? rt.chatOf(body.sessionId) : past && past.roomId === undefined ? rt.chatOf(past.botId) : body.sessionId
          const pending = rt.own(state.views, sessionId)
          if (pending === undefined || pending.id !== body.viewId) return fail('This view is no longer open', 'bot/stale')
          const checked = validateViewAnswer(pending.view, body.action, body.values)
          if (checked.error !== undefined) return fail(checked.error, 'bot/invalid')
          const reply = viewReply(pending, body.action, body.values)
          if (reply === undefined) return fail('Nothing to send', 'bot/invalid')
          // Claim the view before queueing so a second answer is refused.
          delete state.views[sessionId]
          try {
            await rt.ensureCapabilities(sessionId)
            const agent = await rt.resolveAgent(sessionId)
            agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: reply.source }))
            await ctx.sessions.flush(agent.session)
          } catch (error) {
            state.views[sessionId] ??= pending
            throw error
          }
          await rt.save()
          return ok(true)
        }
        // A photo for the next `send`, one per call: a phone's link carries a few MB per
        // message, so photos travel one by one and the message names them.
        case 'stage-image': {
          const mediaType = String(body.mediaType ?? '')
          const data = typeof body.data === 'string' ? body.data : ''
          if (!STAGED_TYPES.has(mediaType) || data === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return fail('This is not a photo Yuyu Bot can send', 'bot/invalid')
          const now = Date.now()
          for (const [id, entry] of staged) if (entry.at < now - STAGED_MS) staged.delete(id)
          const id = randomUUID()
          staged.set(id, { mediaType, data, at: now })
          return ok({ id })
        }
        case 'send': {
          const text = String(body.text ?? '').trim()
          const ids = Array.isArray(body.images) ? body.images.map(String) : []
          if ((text === '' && ids.length === 0) || typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          const images = ids.map(id => staged.get(id))
          if (images.some(entry => entry === undefined)) return fail('A photo did not arrive. Send it again.', 'bot/stale')
          await rt.load()
          await rt.sendUser({
            sessionId: body.sessionId,
            content: [
              ...(text === '' ? [] : [{ type: 'text', text }]),
              ...images.map(({ mediaType, data }) => ({ type: 'image', mediaType, data })),
            ],
          })
          for (const id of ids) staged.delete(id)
          return ok(true)
        }
        case 'btw-delete': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '' || typeof body.cardId !== 'string' || body.cardId === '') return fail('Nothing to delete', 'bot/invalid')
          await rt.load()
          return ok(await rt.btwDelete({ sessionId: body.sessionId, cardId: body.cardId }))
        }
        // Side chats in the Bot's panel: each question is an aside on a fresh
        // snapshot of this Bot's private chat; the earlier finished pairs of
        // that chat ride along. Nothing is written into the Session.
        case 'side-new': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to open', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideNew({ sessionId: body.sessionId }))
        }
        case 'side-ask': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to ask', 'bot/invalid')
          if (body.chatId !== undefined && typeof body.chatId !== 'string') return fail('Nothing to ask', 'bot/invalid')
          if (String(body.text ?? '').trim() === '') return fail('Write a question.', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideAsk({ sessionId: body.sessionId, chatId: body.chatId, recent: body.recent === true, text: String(body.text) }))
        }
        case 'side-cancel': {
          if (typeof body.chatId !== 'string' || body.chatId === '' || typeof body.entryId !== 'string' || body.entryId === '') return fail('Nothing to cancel', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideCancel({ chatId: body.chatId, entryId: body.entryId }))
        }
        case 'side-close': {
          if (typeof body.chatId !== 'string' || body.chatId === '') return fail('Nothing to close', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideClose({ chatId: body.chatId }))
        }
        case 'update-check': {
          const fresh = body.fresh === true
          return ok({ ...(await rt.updateCheck({ fresh })), dsh: (await rt.dshUpdateCheck?.({ fresh })) ?? null })
        }
        case 'update-install':
          return ok(rt.updateStart())
        case 'dsh-update-install':
          return ok(rt.dshUpdateStart?.())
        case 'repo-stars':
          return ok(await rt.repoStars())
        case 'browser-frame': {
          if (rt.browserFrame === undefined && rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          const frame = typeof rt.browserFrame === 'function' ? await rt.browserFrame(String(body.botId ?? '')) : undefined
          if (frame === undefined) return fail('This Bot has no open browser', 'bot/not-found')
          return ok(frame)
        }
        // The Desktop window's long poll for read_browser, and its answers.
        case 'browser-wait': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : ''
          if (clientId === '') return fail('A browser poll needs a clientId', 'bot/invalid')
          await rt.load()
          const requests = await rt.browserChannel.wait(clientId, rt.browserOpen(body.open))
          return ok({ requests, holds: rt.browserChannel.holdSnapshot() })
        }
        case 'browser-result':
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          return ok(rt.browserChannel.result(body))
        case 'browser-takeover': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          // Taking over a handoff keeps its reason, note, and call, so its card stays up.
          const asked = rt.browserChannel.holdOf(botId)
          rt.browserChannel.setHold(botId, asked?.callId !== undefined
            ? { by: 'user', reason: asked.reason, note: asked.note, callId: asked.callId }
            : { by: 'user', reason: 'takeover', note: 'The user is controlling this browser.' })
          return ok(true)
        }
        // A card's 'done' or 'skip' says how the handoff went. The panel's Give back
        // sends no outcome, so its reply only says that control returned to the Bot.
        case 'browser-give-back': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          if (body.outcome !== undefined && !['done', 'skip', 'returned'].includes(body.outcome)) return fail('Nothing to send', 'bot/invalid')
          const hold = rt.browserChannel.holdOf(botId)
          if (hold === null) return fail('This browser is not held', 'bot/forbidden')
          if (body.callId !== undefined && body.callId !== hold.callId) return fail('This handoff is no longer open', 'bot/stale')
          // Claim the hold before queueing so a second answer is refused.
          rt.browserChannel.setHold(botId, null)
          if (hold.callId === undefined) return ok(true)
          try {
            const sessionId = rt.chatOf(botId)
            const reply = handoffReply(hold, body.outcome)
            await rt.ensureCapabilities(sessionId)
            const agent = await rt.resolveAgent(sessionId)
            agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: reply.source }))
            await ctx.sessions.flush(agent.session)
          } catch (error) {
            if (rt.browserChannel.holdOf(botId) === null) rt.browserChannel.setHold(botId, hold)
            throw error
          }
          return ok(true)
        }
        case 'browser-stop': {
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          const sessionId = rt.chatOf(botId)
          if (sessionId && rt.live.get(sessionId)?.turn !== undefined) {
            const agent = await rt.resolveAgent(sessionId)
            agent.cancel({ kind: 'user' })
          }
          for (const room of Object.values(rt.state.rooms ?? {})) {
            if (room.members?.includes(botId)) await rt.stopMemberWork?.(room.id, botId)
          }
          rt.browserChannel?.setHold(botId, { by: 'user', reason: 'stopped', note: 'The user is controlling this browser.' })
          return ok(true)
        }
        case 'im-add':
        case 'im-update':
        case 'im-remove':
        case 'im-pair':
        case 'im-unpair':
        case 'im-chat':
        case 'im-retry':
        case 'im-login-start':
        case 'im-login-wait':
          await rt.load()
          return ok(await rt.imEndpoint(endpoint, body))
        case 'deepseek-services':
        case 'deepseek-services-config':
        case 'deepseek-services-retry':
        case 'deepseek-synthesize':
          return ok(await rt.deepseekEndpoint(endpoint, body, signal))
        case 'local-agents':
        case 'local-agent-models':
        case 'local-agent-refresh':
        case 'local-agent-add':
        case 'local-agent-update':
        case 'local-agent-remove':
          await rt.load()
          return ok(await rt.localAgentsEndpoint(endpoint, body))
        // "New session" and "open an earlier session" on an abot's chat: ordinary
        // parts moves (parts.js), the same mechanism every Bot's chat uses.
        case 'bot-new-part': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.newPart(rt.chatOf(bot.id)))
        }
        case 'bot-open-part': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.switchPart(bot.id, String(body.sessionId ?? '')))
        }
        case 'diagnostics':
          await rt.load()
          return ok(await rt.diagnostics.report(body))
        case 'diagnostics-log':
          return ok(await rt.diagnostics.logText())
        case 'diagnostics-clear':
          await rt.diagnostics.clear()
          return ok(true)
        case 'ade-task-detail': {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          if (taskId === '') return fail('A taskId is required', 'bot/invalid')
          if (rt.ade === undefined) return fail('ADE module is not available', 'bot/internal')
          await rt.load()
          return ok(await rt.ade.getTaskDetail({
            taskId,
            artifact: body.artifact,
            reviewFile: body.reviewFile,
            offset: body.offset,
            limit: body.limit,
          }, { kind: 'user' }))
        }
        case 'ade-task-review': {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          if (taskId === '') return fail('A taskId is required', 'bot/invalid')
          if (body.botId !== undefined || (body.reviewerId !== undefined && body.reviewerId !== 'user')) {
            return fail('ade-task-review is restricted to the host user; Bots must call ade_review.', 'bot/forbidden', { httpStatus: 403 })
          }
          if (rt.ade === undefined) return fail('ADE module is not available', 'bot/internal')
          await rt.load()
          return ok(await rt.ade.reviewTask({
            taskId,
            verdict: body.verdict,
            round: body.round,
            diffSha256: body.diffSha256,
            note: body.note,
            reviewer: { id: 'user', name: 'User', channel: 'ui' },
          }))
        }
        case 'ade-task-rework': {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          if (taskId === '') return fail('A taskId is required', 'bot/invalid')
          if (body.botId !== undefined) {
            return fail('ade-task-rework is restricted to the host user; Bots must call ade_rework.', 'bot/forbidden', { httpStatus: 403 })
          }
          if (rt.ade === undefined) return fail('ADE module is not available', 'bot/internal')
          await rt.load()
          return ok(await rt.ade.reworkTask({
            caller: { kind: 'user' },
            taskId,
            brief: body.brief,
            force: body.force === true,
            reason: body.reason,
          }))
        }
        case 'ade-worktree-action': {
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
          const action = typeof body.action === 'string' ? body.action.trim() : ''
          if (taskId === '' || (action !== 'archive' && action !== 'remove')) {
            return fail('ade-worktree-action requires taskId and action ("archive" or "remove")', 'bot/invalid')
          }
          if (rt.ade === undefined) return fail('ADE module is not available', 'bot/internal')
          await rt.load()
          return ok(action === 'remove' ? await rt.ade.removeWorktree(taskId) : await rt.ade.archiveWorktree(taskId))
        }
        default:
          if (endpoint.startsWith('computer-')) {
            await rt.load()
            return ok(await rt.computerEndpoint(endpoint.slice('computer-'.length), body))
          }
          return fail(`Unknown endpoint ${endpoint}`, 'bot/not-found')
      }
    } catch (error) {
      const code = errorCode(error)
      const message = error?.message ?? String(error)
      if (code === 'bot/internal') rt.noteFailure({ source: 'api', text: `${endpoint}: ${message}`, code: error?.code ?? error?.name, stack: error?.stack })
      const details = {
        ...(error?.details && typeof error.details === 'object' ? error.details : {}),
        ...(error?.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
        ...(error?.exitCode !== undefined ? { exitCode: error.exitCode } : {}),
      }
      return fail(message, code, details)
    }
  }

  rt.phoneServe(handle)

  // How a user message reaches a Session: a Bot id, a group chat's id, or an earlier
  // part of either resolves to its current part. `content` is the prompt blocks DSH
  // takes (text, image, file receipts); `requestId` lands on the message's source.
  async function sendUser({ sessionId: ref, content, requestId = randomUUID() }) {
    const past = rt.pastOwners.get(ref)
    const room = rt.roomOf(ref)
    const sessionId = rt.botOf(ref) ? rt.chatOf(ref)
      : room !== undefined ? rt.sessionOfRoom(room)
        : past?.roomId === undefined && past !== undefined ? rt.chatOf(past.botId)
          : past !== undefined ? rt.sessionOfRoom(rt.roomOf(past.roomId)) : ref
    await rt.ensureCapabilities(sessionId)
    await ctx.sessionController.prompt({
      requestId,
      sessionId,
      mode: 'queue',
      content,
    }, AbortSignal.timeout(30_000))
  }

  // The user's answer to an ask_user card, from the web or an IM chat. A Bot id or an
  // earlier part of its own chat means the current one.
  async function answerQuestion(sessionRef, questionId, answer) {
    const past = rt.pastOwners.get(sessionRef)
    const sessionId = rt.botOf(sessionRef) ? rt.chatOf(sessionRef) : past && past.roomId === undefined ? rt.chatOf(past.botId) : sessionRef
    const question = rt.own(state.questions, sessionId)
    if (question === undefined || question.id !== questionId) throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })
    if (question.room_id !== undefined) return answerGroupQuestion(sessionId, question, answer)
    const reply = questionReply(question, answer)
    if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
    // Claim the question before queueing so a second answer is refused.
    delete state.questions[sessionId]
    try {
      await rt.ensureCapabilities(sessionId)
      const agent = await rt.resolveAgent(sessionId)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: reply.source }))
      await ctx.sessions.flush(agent.session)
    } catch (error) {
      state.questions[sessionId] ??= question
      throw error
    }
    await rt.save()
    return true
  }

  const groupAnswerJobs = new Map()
  const staleQuestion = () => Object.assign(new Error('该提问所属任务已改派或关闭'), { code: 'bot/stale' })

  async function enqueueGroupAnswer(sessionId, question) {
    const run = async () => {
      const agent = await rt.resolveAgent(sessionId)
      const belongs = message => message?.source?.groupDecision?.id === question.id
      if ([...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(belongs)) return
      // A pending outbox survives a restart. An admitted reply is never queued again.
      for (let seq = agent.session.seq - 1; Number.isSafeInteger(seq) && seq >= 0; seq -= 1) {
        const event = agent.session.eventAt(seq)
        if (event === undefined || event.time < question.askedAt) break
        if (event.type === 'user/message' && belongs(event.data)) return
      }
      const bound = groupTaskFor(rt, sessionId, question)
      if (state.questions[sessionId] !== question || question.status !== 'answering' || bound === undefined) {
        if (question.status === 'answering') {
          question.status = 'cancelled'
          await rt.save({ required: true })
        }
        throw staleQuestion()
      }
      const reply = questionReply(question, question.answer)
      const payload = JSON.parse(reply.text)
      payload.question_id = question.question_id
      payload.task_id = question.task_id
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        source: { ...reply.source, groupDecision: { ...bound.ref, id: question.id } },
      }))
      await ctx.sessions.flush(agent.session)
    }
    const known = groupAnswerJobs.get(question.id)
    if (known !== undefined) return known
    const job = run().finally(() => groupAnswerJobs.delete(question.id))
    groupAnswerJobs.set(question.id, job)
    return job
  }

  async function answerGroupQuestion(sessionId, question, answer) {
    if (question.status !== 'pending') throw staleQuestion()
    if (groupTaskFor(rt, sessionId, question) === undefined) {
      question.status = 'cancelled'
      await rt.save({ required: true })
      throw staleQuestion()
    }
    const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
    const reply = questionReply(question, answer)
    if (reply === undefined || custom.length > 2000) throw Object.assign(new Error('Choose an option or enter up to 2000 characters'), { code: 'bot/invalid' })

    question.status = 'answering'
    question.answer = JSON.parse(reply.text).answers[0]
    try { await rt.save({ required: true }) } catch (error) {
      question.status = 'pending'
      delete question.answer
      throw error
    }
    await enqueueGroupAnswer(sessionId, question)
    return true
  }

  // Check after host input resolution and before it can enter model context.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const admitted = new Set()
    const valid = []
    for (const message of decision.messages) {
      const binding = message.source?.groupDecision
      if (binding === undefined) { valid.push(message); continue }
      const question = state.questions[agent.id]
      if (question?.id !== binding.id || question.status !== 'answering' || admitted.has(binding.id)) continue
      if (groupTaskFor(rt, agent.id, binding) === undefined) {
        question.status = 'cancelled'
        await rt.save({ required: true })
        continue
      }
      question.status = 'answered'
      question.answeredAt = Date.now()
      releaseHumanWait(rt, agent.id, question)
      await rt.save({ required: true })
      if (groupTaskFor(rt, agent.id, binding) === undefined) {
        question.status = 'cancelled'
        await rt.save({ required: true })
        continue
      }
      admitted.add(binding.id)
      valid.push(message)
    }
    if (valid.length === decision.messages.length) return decision
    return valid.length === 0 ? { kind: 'reject' } : { ...decision, messages: valid }
  }, { prepend: true })

  Object.assign(rt, { sendUser, answerQuestion })

  // An exact Fetch route on the shared /api channel; the browser authenticates with its session cookie.
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body
      try { body = await request.json() } catch { body = {} }
      const result = await handle(String(body?.endpoint ?? ''), body?.payload, request.signal)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }), 'yuyu-bot: api route')

  ctx.effect(() => {
    void rt.load().then(() => {
      if (rt.readOnly?.() !== undefined) return
      for (const [sessionId, question] of Object.entries(state.questions ?? {})) {
        if (question.room_id === undefined || question.status !== 'answering') continue
        if (question.answer === undefined) {
          question.status = 'pending'
          void rt.save()
          continue
        }
        void enqueueGroupAnswer(sessionId, question).catch(error => rt.warn('yuyu-bot: group answer recovery: %s', error))
      }
    }).catch(error => rt.warn('yuyu-bot: group answer startup: %s', error))
    // Registered last, so this disposer runs before the state lock is released.
    // In-flight side questions abort here; their entries stay answering for the
    // next owner.
    return () => Promise.all([rt.btwDispose?.(), rt.sideDispose?.()])
  }, 'yuyu-bot: load state')
}
