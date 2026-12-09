// DeepSeek's document and speech services (api.deepseek.com/v1/tools/{ocr,asr,tts}):
// an optional OCR tool for every Bot, a speech-to-text provider for DSH's voice input,
// and speech synthesis for the voice chat's own reading. These are paid calls on the
// official endpoint only, billed on the user's DeepSeek API key — never the account
// sign-in — and each is off until the user turns it on or selects it.
// https://api-docs.deepseek.com/guides/ocr.md /asr.md /tts.md
//
// Check the provider profile, catalog and any launch-environment layers the host
// exposes before resolving the key through the `credentials` seam. A model route
// pointing outside api.deepseek.com must not lend its key to the official endpoint.
// `own` is spelled out here (same shape as store.js') rather than imported, so the
// speech half of this module still loads with no local import of its own — that is the
// property the offline criterion leans on. The document half needs `defineTool` from
// the host's tools package, which is a platform module the shell seeds, not a local
// file: the module therefore imports exactly one package and no local file.
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
const own = (table, key) => (table != null && Object.hasOwn(table, key) ? table[key] : undefined)

// The text answer every team tool gives (tools.js exports the same shape).
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

const OFFICIAL_ORIGIN = 'https://api.deepseek.com'
const DEFAULT_REF = 'DEEPSEEK_API_KEY'
const PROVIDER = 'deepseek-official'
const ASR_PROVIDER_ID = 'deepseek-asr'
// The API detects the language itself; 'auto' is the only honest hint to advertise.
const ASR_LANGUAGES = ['auto']
const TTS_VOICES = ['stella', 'tide']

const OCR_MAX_BYTES = 100 * 1024 * 1024
const OCR_TIMEOUT_MS = 175_000
const ASR_MAX_BYTES = 8 * 1024 * 1024
const ASR_MAX_SECONDS = 120
const ASR_TIMEOUT_MS = 300_000
// The recognized text goes into the tool result up to this length; past it the whole
// result also lands in a file next to the Session's work, which the model then reads.
const OCR_INLINE_MAX = 8_000

// The API's own caps: 10,000 billed characters (a CJK char bills as 2) and a 64 KiB
// request body. Local caps do not exceed either so a call cannot be cut mid-speech.
const TTS_BILLED_MAX = 10_000
const TTS_BODY_MAX = 60 * 1024
const TTS_MAX_BYTES = 40 * 1024 * 1024
const TTS_TIMEOUT_MS = 300_000

const billedLength = text => [...text].reduce((total, char) => total + (/\p{Script=Han}/u.test(char) ? 2 : 1), 0)

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const unavailable = message => Object.assign(new Error(message), { code: 'bot/unavailable' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

// The env override the DeepSeek adapter reads, frozen at module load. DSH's adapter
// reads a snapshot taken when the process started, not the live environment. Keep our
// own load-time copy for hosts without that service, so an override cleared after
// startup is still evidence.
const BASE_URL_ENV = 'DEEPSEEK_BASE_URL'
const LAUNCH_SOURCES = ['process', 'project-env', 'user-env']
const originOf = (raw) => {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try { return new URL(raw).origin } catch { return 'unparseable' }
}
const BOOT_ENV_ORIGIN = originOf(typeof process === 'object' ? process.env?.[BASE_URL_ENV] : undefined)

// A provider can move its endpoint per model, not only per provider: DSH's own Models
// page writes a baseURL on the model. Every such field is an endpoint the credential
// could travel to, so all of them are read before a shared one is let out.
const modelOrigins = (entry, profile) => {
  const found = []
  const take = (model) => {
    if (model === null || typeof model !== 'object') return
    found.push(originOf(model.baseURL), originOf(model.endpoint))
  }
  for (const source of [entry?.models, profile?.models]) {
    if (Array.isArray(source)) source.forEach(take)
    else if (source !== null && typeof source === 'object') Object.values(source).forEach(take)
  }
  return found.filter(origin => origin !== undefined)
}

export const defaultServices = () => ({ ocr: false, tts: 'system', voice: 'stella' })

// What the user saved, cleaned into the shape the status answers. Unknown fields drop.
export function normalizeServices(input) {
  const out = {}
  if (input?.ocr === true) out.ocr = true
  if (input?.tts === 'deepseek' || input?.tts === 'system') out.tts = input.tts
  if (TTS_VOICES.includes(input?.voice)) out.voice = input.voice
  return out
}
const servicePrefs = rt => ({ ...defaultServices(), ...normalizeServices(rt.state?.prefs?.deepseekServices) })

const concat = (chunks) => {
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0)
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength }
  return out
}

export function install(rt) {
  const { ctx } = rt
  const credentials = () => ctx.get?.('credentials')
  const isRef = value => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)

  // The official DeepSeek route may point somewhere else — a gateway the user gave a
  // baseURL in settings. Then its stored key is that gateway's, and must not go to
  // api.deepseek.com, not even when it happens to be named DEEPSEEK_API_KEY.
  // Which credential these services may spend: every layer that can move the DeepSeek
  // route is asked, and any layer that points somewhere other than api.deepseek.com
  // refuses the call. A provider that references the same credential shares it, and a
  // shared credential only goes out when that provider's endpoint is provably official —
  // an adapter can name the key and route elsewhere without ever naming an endpoint.
  // With no evidence either way the route is taken as official.
  //
  function routeLayers(entry, official = false) {
    const service = ctx.get?.('launchEnvironment')
    const names = new Set(entry?.baseURLEnv ?? [])
    if (official) names.add(BASE_URL_ENV)
    const layers = []
    const add = (layer, read) => {
      let origin
      // A failed host read is not evidence of a clean route. Don't expose the host error.
      try { origin = originOf(read()?.value) } catch { origin = 'unparseable' }
      if (origin !== undefined) layers.push([layer, origin])
    }
    for (const name of names) {
      const layer = `${name} in the DSH launch snapshot`
      if (typeof service?.getFrom === 'function') {
        // A combined read would hide lower layers behind the highest-priority value.
        for (const source of LAUNCH_SOURCES) add(`${layer}: ${source}`, () => service.getFrom(name, [source]))
      } else {
        add(layer, () => service?.get?.(name))
      }
      const live = originOf(typeof process === 'object' ? process.env?.[name] : undefined)
      if (live !== undefined) layers.push([`${name} now`, live])
    }
    if (official && BOOT_ENV_ORIGIN !== undefined) layers.push([`${BASE_URL_ENV} when this plugin loaded`, BOOT_ENV_ORIGIN])
    return layers
  }

  function keyRoute() {
    let ref = DEFAULT_REF
    const providers = ctx.llm?.listConfigurableProviders?.() ?? []
    const entry = providers.find(candidate => candidate.provider === PROVIDER)
    const sections = providers.length === 0 ? [] : ctx.get?.('settings')?.describe?.({ redactSecrets: true }) ?? []
    const profileOf = candidate => candidate?.settingsPath.reduce(
      (value, key) => value?.[key], sections.find(row => row.ns === candidate.settingsNs)?.value,
    )
    const profile = profileOf(entry)
    if (typeof profile?.apiKeyEnv === 'string' && isRef(profile.apiKeyEnv)) ref = profile.apiKeyEnv

    // Collect every veto, then decide once.
    const vetoes = []
    const profileURL = typeof profile?.baseURL === 'string' && profile.baseURL.trim() !== '' ? profile.baseURL : undefined
    if (profileURL !== undefined) {
      const origin = originOf(profileURL)
      if (origin !== OFFICIAL_ORIGIN) vetoes.push([origin, 'Settings → Models'])
    }
    for (const [layer, origin] of routeLayers(entry, true)) {
      if (origin !== OFFICIAL_ORIGIN) vetoes.push([origin, layer])
    }
    const defaultOrigin = originOf(entry?.defaultBaseURL)
    if (defaultOrigin !== undefined && defaultOrigin !== OFFICIAL_ORIGIN) vetoes.push([defaultOrigin, 'the provider default'])

    if (vetoes.length > 0) {
      const [origin, layer] = vetoes[0]
      return {
        blocked: `the DeepSeek model route points at ${origin === 'unparseable' ? 'an unreadable endpoint' : origin} (from ${layer}), so the credential ${ref} belongs to that endpoint. Point every layer at api.deepseek.com to turn speech synthesis on`,
      }
    }

    // A credential named in an environment is one entry whatever its case — on Windows
    // `deepseek_api_key` and `DEEPSEEK_API_KEY` resolve to the same variable. A name that
    // is not a variable (a managed file's) stays case-sensitive.
    const sameCredential = (left, right) => {
      if (typeof left !== 'string' || typeof right !== 'string') return false
      if (left === right) return true
      return isRef(left) && isRef(right) && left.toLowerCase() === right.toLowerCase()
    }

    // A configured route can inherit the credential from the launch environment without
    // ever writing apiKeyEnv: `nativeAuth.env` names the variables the adapter reads. That
    // is the same credential by another door — a gateway route inheriting DEEPSEEK_API_KEY
    // would spend this key on api.deepseek.com — so inherited names are collected too.
    //
    // DSH hands `env` over as an array. Reading it as a single value dropped every entry
    // (they are not strings), which is the same "could not read it, so treat it as absent"
    // mistake this check exists to stop — so both shapes are read, and a value that is
    // neither shape is ignored on purpose rather than folded into "no conflict".
    const nameList = value => (Array.isArray(value) ? value : [value]).filter(name => typeof name === 'string' && name !== '')
    const inheritedRefs = (candidate) => {
      const auth = candidate?.nativeAuth
      return [...nameList(auth?.env), ...nameList(auth?.envs)]
    }

    // An unconfigured catalog entry references nothing, so it is not evidence of
    // ownership — a dormant row in the catalog must never refuse a real route. A
    // configured route that names this very credential, explicitly or by inheritance,
    // shares it.
    for (const candidate of providers) {
      if (candidate.provider === PROVIDER) continue
      const otherProfile = profileOf(candidate)
      const configured = otherProfile !== undefined
      // DSH only falls back to native auth when the profile does not name a credential, so
      // an explicit apiKeyEnv settles it: reading nativeAuth.env alongside one refused a
      // gateway that had configured its own key — a false refusal invented by this check.
      const explicitRef = typeof otherProfile?.apiKeyEnv === 'string' && otherProfile.apiKeyEnv !== ''
      const inherited = configured && !explicitRef ? inheritedRefs(candidate).find(name => sameCredential(name, ref)) : undefined
      if (!sameCredential(otherProfile?.apiKeyEnv, ref) && inherited === undefined) continue
      // The key about to be spent is that provider's too. It may only go out when that
      // provider's endpoint is provably api.deepseek.com: an adapter that names the key
      // and never names its endpoint (opencode-go) proves nothing, so a missing endpoint
      // is a conflict rather than a clean route.
      const stated = [
        originOf(otherProfile.baseURL),
        originOf(candidate.defaultBaseURL),
        // A model-level override wins over the provider row at call time, so it is
        // exactly the field a shared credential must clear.
        ...modelOrigins(candidate, otherProfile),
      ].filter(origin => origin !== undefined)
      // Both the catalog row and the saved profile can name endpoint variables; the
      // layers are asked for every name either of them gives.
      const endpointNames = [...(candidate.baseURLEnv ?? []), ...(otherProfile.baseURLEnv ?? [])]
        .filter(name => typeof name === 'string')
      const evidence = [...stated, ...routeLayers({ baseURLEnv: endpointNames }).map(([, origin]) => origin)]
      if (evidence.length > 0 && evidence.every(origin => origin === OFFICIAL_ORIGIN)) continue
      const how = inherited !== undefined && !sameCredential(otherProfile?.apiKeyEnv, ref)
        ? `inherits ${ref} from ${inherited} in its launch environment`
        : `explicitly uses ${ref}`
      return { blocked: `the non-official provider ${candidate.provider} ${how}, and its endpoint is not provably ${OFFICIAL_ORIGIN}. Configure an independent official credential under Settings → Models` }
    }
    return { ref }
  }

  async function describeKey() {
    const route = keyRoute()
    if (route.blocked !== undefined) {
      return { ref: DEFAULT_REF, configured: false, reason: `鱼鱼 cannot tell the DeepSeek key from another server's: ${route.blocked}.` }
    }
    const creds = credentials()
    if (creds === undefined) return { ref: route.ref, configured: false, reason: 'This DSH has no credential store.' }
    const info = await creds.describe(route.ref).catch(() => undefined)
    return { ref: route.ref, configured: info?.configured === true }
  }

  // The value itself, resolved only at call time (a changed key reaches the next call).
  async function resolveKey() {
    const key = await describeKey()
    if (key.configured !== true) {
      throw unavailable(key.reason ?? `The DeepSeek API key (${key.ref}) is not set. Add it under Settings → Models; text to speech bills that key directly on api.deepseek.com.`)
    }
    const resolved = await credentials().resolve(key.ref).catch(() => undefined)
    if (resolved?.value === undefined) throw unavailable(`The DeepSeek API key (${key.ref}) could not be read.`)
    return { value: resolved.value, ref: key.ref }
  }

  // Upstream failures answer with the HTTP status and a fixed phrase per status; the
  // body may quote the request or the key, so nothing from it crosses into the answer.
  const STATUS_TEXT = {
    400: 'the request was refused',
    401: 'the DeepSeek API key was not accepted',
    402: 'the account balance is not enough for this call',
    429: 'too many calls in progress — try again',
    500: 'the service could not process the text',
    503: 'the service is busy — try again later',
    504: 'the service ran out of time',
  }
  const statusDetail = status => ` — ${STATUS_TEXT[status] ?? 'the service reported an error'}`

  // One request: a single deadline covers the headers and the whole body read; the
  // caller's signal and the module unload both cancel it. Redirects are refused
  // outright — the key must never leave api.deepseek.com.
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('yuyu-bot stopped')) }, 'yuyu-bot: deepseek services')
  async function requestService(path, init = {}, { timeoutMs, signal } = {}) {
    lifetime.signal.throwIfAborted()
    signal?.throwIfAborted?.()
    const { value: key, ref: keyRef } = await resolveKey()
    const deadline = new AbortController()
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(new Error('DeepSeek did not answer in time')), timeoutMs)
    const combined = AbortSignal.any([lifetime.signal, deadline.signal, ...(signal === undefined ? [] : [signal])])
    let response
    try {
      response = await fetch(`${OFFICIAL_ORIGIN}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${key}`, ...init.headers },
        signal: combined,
        redirect: 'error',
      })
    } catch (error) {
      clearTimeout(timer)
      // Never rethrow what fetch threw: it can carry the request (and its headers, the
      // Authorization one included) on `error.cause`, and channel.js answers with the
      // message verbatim. Everything leaves as a fixed phase plus the abort reason's
      // class, and nothing greppable for a key.
      if (combined.aborted) {
        const why = combined.reason?.message === 'DeepSeek did not answer in time'
          ? 'DeepSeek did not answer in time'
          : 'the answer was cancelled'
        throw refused(`Speech synthesis stopped: ${why}.`)
      }
      const kind = error?.name === 'TypeError' ? 'the connection failed' : 'the request failed'
      throw refused(`Speech synthesis could not be sent — ${kind}.`)
    }
    const read = async (maxBytes) => {
      const reader = response.body?.getReader?.()
      if (reader === undefined) return new Uint8Array(await response.arrayBuffer())
      const chunks = []
      let size = 0
      for (;;) {
        const { done: ended, value } = await reader.read()
        if (ended) break
        size += value.byteLength
        if (size > maxBytes) {
          await reader.cancel().catch(() => {})
          throw refused(`DeepSeek returned more data than expected (over ${Math.floor(maxBytes / 1024 / 1024)} MiB)`)
        }
        chunks.push(value)
      }
      return concat(chunks)
    }
    const done = () => {
      clearTimeout(timer)
      void response.body?.cancel?.().catch(() => {})
    }
    return { response, read, done, ref: keyRef }
  }

  // Both shapes from the guides: an HTTP error before work starts, and an HTTP 200
  // whose body carries {error} when recognition already began. The status text is
  // fixed; upstream messages stay on the wire.
  async function jsonResult(call, what, status, maxBytes = 16 * 1024 * 1024) {
    if (!status.ok) {
      call.done()
      throw refused(`${what} failed (HTTP ${status.status})${statusDetail(status.status)}`)
    }
    try {
      const text = await call.read(maxBytes)
      const body = (() => { try { return JSON.parse(new TextDecoder().decode(text).trim()) } catch { return undefined } })()
      // A 200 with an error body gets the same fixed phrase as its status; the
      // upstream type and message can quote the request, so neither comes back.
      if (body?.error !== undefined) throw refused(`${what} failed — the service reported an error`)
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw refused(`${what} failed: DeepSeek returned no usable answer (HTTP ${status.status})`)
      return body
    } finally {
      call.done()
    }
  }

  // The last answer the endpoint gave for this key: 'auth' after a 401 or 403, 'balance'
  // after a 402, cleared by any accepted call. "Configured" says a key exists; "ready"
  // also needs it to work.
  // What the endpoint last said about a credential: 'auth' after a 401 or 403, 'balance'
  // after a 402. Recorded per ref, so a different key starts clean and the same one keeps
  // its verdict until the retry action below.
  let lastKeyFailure

  // ---- speech-to-text -----------------------------------------------------------
  // One provider for DSH's voice input. It has no model to download: readiness is
  // exactly "the API key resolves", which the Settings page renders as setup state.
  // The registry itself tracks provider registration; this flag lets the status
  // answer why it did not happen (service missing vs. id taken).
  let asrRegistration = 'pending'
  let asrReady = null
  const asrListeners = new Set()
  let asrGeneration = 0
  const setAsrReady = (ready) => {
    if (ready === asrReady) return
    asrReady = ready
    for (const listener of asrListeners) listener()
  }
  // A refresh that started later always wins; an older answer landing after it
  // (or after unload) cannot roll readiness back. Returns the described key so
  // status callers get a consistent key/readiness pair from one check.
  const refreshAsrKey = () => {
    const generation = ++asrGeneration
    return describeKey().then((key) => {
      if (generation === asrGeneration && !lifetime.signal.aborted) setAsrReady(key.configured === true)
      return key
    }, () => {
      if (generation === asrGeneration && !lifetime.signal.aborted) setAsrReady(false)
      return { ref: DEFAULT_REF, configured: false }
    })
  }

  async function transcribe(input, signal) {
    const audio = input?.audio
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0) throw new Error('No audio was recorded')
    if (audio.byteLength > ASR_MAX_BYTES) throw new Error('The recording is larger than 8 MiB')
    const seconds = wavSeconds(audio)
    if (seconds !== undefined && seconds > ASR_MAX_SECONDS) throw new Error('The recording is longer than 120 seconds')
    const began = performance.now()
    const form = new FormData()
    form.append('file', new Blob([audio]), 'speech.wav')
    const call = await requestService('/v1/tools/asr', { method: 'POST', body: form }, { timeoutMs: ASR_TIMEOUT_MS, signal })
    const body = await jsonResult(call, 'Speech recognition', call.response)
    const text = typeof body.text === 'string' ? body.text : ''
    return {
      text,
      audioSeconds: typeof body.duration_ms === 'number' ? body.duration_ms / 1000 : seconds ?? 0,
      inferenceSeconds: (performance.now() - began) / 1000,
    }
  }

  // Duration of a 16-bit PCM WAV from its header; other containers defer to the API.
  function wavSeconds(audio) {
    if (audio.byteLength < 44
      || String.fromCharCode(...audio.subarray(0, 4)) !== 'RIFF'
      || String.fromCharCode(...audio.subarray(8, 12)) !== 'WAVE') return undefined
    const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
    let at = 12
    let rate
    let channels
    let dataBytes
    while (at + 8 <= audio.byteLength) {
      const id = String.fromCharCode(...audio.subarray(at, at + 4))
      const size = view.getUint32(at + 4, true)
      if (id === 'fmt ' && size >= 16) {
        if (at + 24 > audio.byteLength) return undefined
        if (view.getUint16(at + 8, true) !== 1 || view.getUint16(at + 22, true) !== 16) return undefined
        channels = view.getUint16(at + 10, true)
        rate = view.getUint32(at + 12, true)
      }
      if (id === 'data') dataBytes = Math.min(size, audio.byteLength - at - 8)
      at += 8 + size + (size % 2)
    }
    return rate > 0 && channels > 0 && dataBytes !== undefined ? dataBytes / (2 * channels) / rate : undefined
  }

  const asrProvider = {
    info: {
      id: ASR_PROVIDER_ID,
      name: 'DeepSeek Speech Recognition',
      location: 'cloud',
      languages: ASR_LANGUAGES,
    },
    preparation: {
      snapshot() {
        return asrReady === true ? { phase: 'ready' } : { phase: 'unprepared' }
      },
      subscribe(listener) {
        asrListeners.add(listener)
        return () => asrListeners.delete(listener)
      },
      // Nothing to prepare: the check only re-reads whether the key is set.
      prepare() { void refreshAsrKey() },
      async cancel() {},
    },
    async transcribe(input, signal) {
      if (asrReady !== true) await refreshAsrKey()
      if (asrReady !== true) {
        const key = await describeKey()
        throw new Error(key.reason ?? `DeepSeek speech recognition needs the DeepSeek API key (${key.ref}); set it under Settings → Models.`)
      }
      return transcribe(input, signal)
    },
  }
  void refreshAsrKey()

  const mountAsr = (sub) => {
    sub.effect(() => {
      let unregister
      try {
        const service = ctx.get?.('speechToText') ?? ctx.speechToText
        unregister = service.register(asrProvider)
        asrRegistration = 'registered'
        void refreshAsrKey()
      } catch (error) {
        asrRegistration = `another provider already answers as ${ASR_PROVIDER_ID}: ${error?.message ?? error}`
      }
      // Readiness re-reads on key changes, on the route's settings document
      // (baseURL/apiKeyEnv may move the effective endpoint), and on the provider
      // directory changing — each can change what the key means.
      const offs = [
        ctx.on?.('credentials/reference-updated', () => void refreshAsrKey()),
        ctx.on?.('settings/document-updated', () => void refreshAsrKey()),
        ctx.on?.('llm/adapters-updated', () => void refreshAsrKey()),
      ]
      return async () => {
        asrRegistration = 'pending'
        for (const off of offs) off?.()
        if (unregister !== undefined) await unregister()
      }
    }, 'yuyu-bot: deepseek speech provider')
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['speechToText'], mountAsr)
    } catch {
      // speechToText absent from this composition: ASR stays unregistered.
    }
  } else if (ctx.get?.('speechToText') !== undefined) {
    mountAsr(ctx)
  }

  // ---- Text to speech -----------------------------------------------------------
  async function synthesize(body, signal) {
    const prefs = servicePrefs(rt)
    if (prefs.tts !== 'deepseek') throw unavailable('DeepSeek text-to-speech is off. Turn it on in 鱼鱼 settings.')
    const text = typeof body?.text === 'string' ? body.text : ''
    if (text.trim() === '') throw invalid('Give the text to read')
    const voice = body?.voice === undefined ? prefs.voice : String(body.voice)
    if (!TTS_VOICES.includes(voice)) throw invalid(`Voice must be one of ${TTS_VOICES.join(', ')}`)
    const billed = billedLength(text)
    if (billed > TTS_BILLED_MAX) throw invalid(`The text is too long to read in one go (${billed} billed characters; at most ${TTS_BILLED_MAX}). Split it into shorter parts.`)
    const requestBody = { text, voice_id: voice, format: 'wav' }
    if (Buffer.byteLength(JSON.stringify(requestBody)) > TTS_BODY_MAX) throw invalid('The text is too long to send in one request')
    const call = await requestService('/v1/tools/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(requestBody),
    }, { timeoutMs: TTS_TIMEOUT_MS, signal })
    if (!call.response.ok) {
      call.done()
      if (call.response.status === 401 || call.response.status === 403) lastKeyFailure = { kind: 'auth', ref: call.ref }
      else if (call.response.status === 402) lastKeyFailure = { kind: 'balance', ref: call.ref }
      throw refused(`Speech synthesis failed (HTTP ${call.response.status})${statusDetail(call.response.status)}`)
    }
    lastKeyFailure = undefined
    let audio
    try {
      audio = await call.read(TTS_MAX_BYTES)
    } catch (error) {
      // A body that dies mid-read (aborted stream, reset connection, over-cap) is a
      // classified refusal — the original error never leaves this module.
      if (error?.code === 'bot/refused') throw error
      throw refused('Speech synthesis could not be read back — the connection ended early.')
    } finally {
      call.done()
    }
    // The API cuts an in-flight synthesis off mid-stream. The WAV is checked as far
    // as the headers permit: RIFF/WAVE must be there, a finite declared size must be
    // met, and a declared data chunk must be whole. An unknown-length streaming
    // header (0xFFFFFFFF) is not a failure on its own.
    if (audio.byteLength < 12 || String.fromCharCode(...audio.subarray(0, 4)) !== 'RIFF' || String.fromCharCode(...audio.subarray(8, 12)) !== 'WAVE') {
      throw refused('Speech synthesis returned no audio')
    }
    const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
    const riffSize = view.getUint32(4, true)
    if (riffSize !== 0 && riffSize !== 0xFFFFFFFF && riffSize + 8 > audio.byteLength) {
      throw refused('Speech synthesis ended early; try again')
    }
    let at = 12
    let sawData
    while (at + 8 <= audio.byteLength) {
      const id = String.fromCharCode(...audio.subarray(at, at + 4))
      const size = view.getUint32(at + 4, true)
      if (id === 'data') sawData = { at, size }
      at += 8 + size + (size % 2)
    }
    if (sawData === undefined || (sawData.size !== 0xFFFFFFFF && audio.byteLength < sawData.at + 8 + sawData.size)) {
      throw refused('Speech synthesis ended early; try again')
    }
    return { audioBase64: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString('base64'), mediaType: 'audio/wav' }
  }

  // The way back from a refused key or an empty balance: drop the recorded verdict so the
  // next call is tried again. Nothing is spent here to check it, so the answer stays
  // honest — the pane may try, and a failure is recorded again on the spot.
  async function retryServices() {
    lastKeyFailure = undefined
    return servicesStatus()
  }

  // ---- OCR ----------------------------------------------------------------------
  const PURPOSES = ['text_recognition', 'rich_layout_recognition']
  const OCR_MIMES = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
  const nameOfPath = value => basename(value) || 'document'
  const mimeOfName = value => OCR_MIMES[(nameOfPath(value).split('.').pop() ?? '').toLowerCase()] ?? 'application/octet-stream'

  // The ref named by attachment_id must be in the calling Session's own
  // messages — a file upload or an image upload; a guessed id reads nothing.
  async function attachmentOf(exec, attachmentId) {
    const session = exec.agent?.session
    if (session === undefined || typeof session.eventAt !== 'function') throw refused('This file is not an upload in this conversation')
    for (const seq of session.surface?.nodes ?? []) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
      const message = session.deriveEventMessage(event)
      for (const block of message?.content ?? []) {
        if ((block?.type === 'file' || block?.type === 'image') && String(block.attachment?.attachmentId) === attachmentId) {
          return { kind: block.type, ref: block.attachment }
        }
      }
    }
    throw invalid('That attachment is not in this conversation; upload the file or image to the chat, or give a path in your working folder')
  }

  async function inputBytes(exec, args) {
    const attachments = ctx.get?.('attachments')
    const path = typeof args.path === 'string' && args.path.trim() !== '' ? args.path : undefined
    const attachmentId = typeof args.attachment_id === 'string' && args.attachment_id !== '' ? args.attachment_id : undefined
    if ((path === undefined) === (attachmentId === undefined)) {
      throw invalid('Give exactly one of path or attachment_id')
    }
    if (attachmentId !== undefined) {
      if (attachments === undefined) throw unavailable('This DSH cannot read uploaded files')
      const found = await attachmentOf(exec, attachmentId)
      if (found.kind === 'image') {
        if (typeof attachments.readImage !== 'function') throw unavailable('This DSH cannot read uploaded images')
        const { data, ref } = await attachments.readImage(found.ref, exec.signal)
        if (data.byteLength > OCR_MAX_BYTES) throw invalid('The image is larger than 100 MiB')
        const mediaType = typeof ref.mediaType === 'string' && ref.mediaType !== '' ? ref.mediaType : 'image/png'
        const ext = mediaType.split('/')[1]?.replace(/[^a-z]+/g, '') ?? 'png'
        return { bytes: data, name: nameOfPath(ref.name ?? `image.${ext}`), mediaType }
      }
      const ref = found.ref
      const chunks = []
      let size = 0
      for await (const chunk of attachments.readFileStream(ref, exec.signal)) {
        size += chunk.byteLength
        if (size > OCR_MAX_BYTES) throw invalid('The file is larger than 100 MiB')
        chunks.push(chunk)
      }
      return { bytes: concat(chunks), name: nameOfPath(ref.name ?? 'document'), mediaType: mimeOfName(ref.name ?? '') }
    }
    const fs = ctx.get?.('fs')
    if (fs === undefined) throw unavailable('This DSH cannot read workspace files here')
    const cwd = typeof ctx.get?.('workingDirectory')?.ensure === 'function' && exec.agent !== undefined
      ? await ctx.get('workingDirectory').ensure(exec.agent, exec.signal)
      : undefined
    const target = await fs.resolve(path, { ...(cwd !== undefined ? { cwd } : {}), signal: exec.signal })
    const info = await fs.stat(target, exec.signal)
    if (info === undefined) throw invalid(`There is no file at ${path}`)
    if (info.type !== 'file') throw invalid(`${path} is not a file`)
    const processPath = typeof fs.processPath === 'function' ? fs.processPath(target) : target.displayPath
    if (typeof rt.inData === 'function' && await rt.inData(processPath)) {
      throw invalid(`${path} is inside DeepSeek Harness or team data, which Bots cannot read`)
    }
    const bytes = await fs.readBytes(target, exec.signal, OCR_MAX_BYTES)
    return { bytes, name: nameOfPath(processPath), mediaType: mimeOfName(processPath) }
  }

  // Trim without splitting a UTF-16 surrogate pair.
  const sliceSafe = (text, max) => {
    if (text.length <= max) return text
    const code = text.charCodeAt(max - 1)
    return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
  }

  // A long result's whole text is filed so the model can read it back. Non-private
  // Sessions use DSH's spill store. A private Bot's text must stay inside a path
  // that names the Bot's own Session id: the default spill backend hashes that id
  // into the directory name, which ownerOfPath does not see, so another Bot could
  // glob and read it. Those results go under the Bot's own folder instead, and
  // never fall back to the shared spill store or an oversized inline reply that
  // DSH could re-spill into a shared temp directory.
  async function spillPrivate(bot, sessionId, text, suggestedName) {
    if (rt.readOnly?.() !== undefined) return { privateTruncated: true }
    const base = typeof bot?.workDir === 'string' && bot.workDir !== '' ? bot.workDir : undefined
    if (base === undefined) return { privateTruncated: true }
    const dir = join(base, '.ocr', bot.id, sessionId)
    // One file per recognition: two long results with the same basename in one
    // Session would otherwise share a path, and earlier locators would then
    // read the later text. The directory still names the literal Bot and Session.
    const locator = join(dir, `${randomUUID()}-${suggestedName}`)
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(locator, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      return {
        locator,
        bytes: Buffer.byteLength(text, 'utf8'),
        retrievalHint: 'Use read with offset/limit, or grep this path to search within it.',
      }
    } catch (error) {
      rt.warn('yuyu-bot: OCR result spill failed: %s', error)
      return { privateTruncated: true }
    }
  }

  async function spillResult(exec, text, name, { isPrivateBot = false, privateBot } = {}) {
    const sessionId = exec.agent?.session?.id
    if (sessionId === undefined) return isPrivateBot ? { privateTruncated: true } : undefined
    const safeStem = name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 64) || 'document'
    const suggestedName = `${safeStem}.ocr.txt`
    if (isPrivateBot) return spillPrivate(privateBot, sessionId, text, suggestedName)
    const store = ctx.get?.('spillStore')
    if (store === undefined) return undefined
    try {
      return await store.saveText({
        owner: { sessionId },
        source: { kind: 'tool', toolName: 'read_document', callId: exec.callId ?? 'read_document', label: name },
        suggestedName,
        content: text,
      })
    } catch (error) {
      rt.warn('yuyu-bot: OCR result spill failed: %s', error)
      return undefined
    }
  }

  async function ocrDocument(args, exec) {
    const prefs = servicePrefs(rt)
    if (prefs.ocr !== true) throw unavailable('DeepSeek document recognition is off. Ask the user to turn it on in DS Bot settings.')
    const purpose = args.purpose === undefined ? 'text_recognition' : String(args.purpose)
    if (!PURPOSES.includes(purpose)) throw invalid(`purpose must be ${PURPOSES.join(' or ')}`)
    // Snapshot privacy ownership before the long OCR network request, so deleting
    // a private Bot while recognition is in flight cannot downgrade spill isolation.
    const callerBotId = rt.selfOf(exec.agent?.id)
    const callerBot = callerBotId !== undefined && typeof rt.botOf === 'function' ? rt.botOf(callerBotId) : undefined
    const isPrivateBot = callerBot?.private === true
    const input = await inputBytes(exec, args)
    const form = new FormData()
    form.append('purpose', purpose)
    form.append('file', new Blob([input.bytes], { type: input.mediaType }), input.name)
    const call = await requestService('/v1/tools/ocr', { method: 'POST', body: form }, { timeoutMs: OCR_TIMEOUT_MS, signal: exec.signal })
    const body = await jsonResult(call, 'Document recognition', call.response)
    const pages = Array.isArray(body.pages) ? body.pages : []
    const count = typeof body.page_count === 'number' ? body.page_count : pages.length
    if (pages.length === 0) throw refused('Document recognition returned no pages')
    const whole = pages.map((page) => {
      const index = typeof page?.index === 'number' ? page.index : '?'
      const cut = page?.finish_reason === 'length' ? ' — possibly incomplete' : ''
      return `[page ${index}${cut}]\n${typeof page?.text === 'string' ? page.text : ''}`
    }).join('\n\n')
    const head = [`Recognized ${input.name} on api.deepseek.com: ${count} page${count === 1 ? '' : 's'}, ${pages.reduce((total, page) => total + String(page?.text ?? '').length, 0)} characters.`]
    if (pages.some(page => page?.finish_reason === 'length')) head.push('Pages marked "possibly incomplete" were cut at the service\'s per-page output limit.')
    if (whole.length <= OCR_INLINE_MAX) return `${head.join(' ')}\n\n${whole}`
    const spilled = await spillResult(exec, whole, input.name, { isPrivateBot, privateBot: callerBot })
    if (spilled?.privateTruncated === true) {
      const preview = sliceSafe(whole, OCR_INLINE_MAX)
      return `${head.join(' ')} Showing the first ${preview.length} characters; the rest was omitted because this private Bot could not save a private copy.\n\n${preview}\n\n[... ${whole.length - preview.length} more characters omitted]`
    }
    if (spilled === undefined) return `${head.join(' ')} The full result is below; this DSH could not file a copy for later.\n\n${whole}`
    // The locator is the model-facing handle (an absolute path for the local
    // backend); retrievalHint is generic guidance that never names it, so the
    // answer quotes the locator literally for a copyable read/grep target.
    const preview = sliceSafe(whole, OCR_INLINE_MAX)
    return `${head.join(' ')} The full result was saved to ${JSON.stringify(String(spilled.locator))} (${spilled.bytes} bytes). ${spilled.retrievalHint}\n\n${preview}\n\n[... ${whole.length - preview.length} more characters in the saved result]`
  }

  // Off until Settings turns OCR on: a registered schema still costs context tokens
  // and invites the model to call it. addTeamTool/removeTeamTool also update live
  // Agent scopes; unit tests that only install this module fall back to push/splice.
  const readDocument = defineTool({
    name: 'read_document',
    description: 'Read the text of a document or scanned file — PDF, Word, PowerPoint, or an image of a page — with DeepSeek\'s document recognition (a paid call on your DeepSeek API key, enabled in DS Bot settings). Give exactly one of path or attachment_id. The text comes back page by page; a long result is also written to a file you can read.',
    parameters: {
      path: { type: 'string', description: 'Path of a file in your working folder; a relative path starts in that folder. For an uploaded file or image, use attachment_id' },
      attachment_id: { type: 'string', description: 'attachmentId of a file or image uploaded to this conversation; the only way to read an upload with this tool' },
      purpose: { type: 'string', enum: PURPOSES, description: '"text_recognition" (default): direct text extraction for text documents, page recognition otherwise. "rich_layout_recognition": every page recognized with layout and figure locations' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      if (rt.selfOf(exec.agent?.id) === undefined) return 'Only Bots on the team can use read_document.'
      return ocrDocument(args, exec)
    },
  })

  function syncOcrTool() {
    const want = servicePrefs(rt).ocr === true
    const have = rt.teamTools.some(tool => tool.name === 'read_document')
    if (want && !have) {
      if (typeof rt.addTeamTool === 'function') rt.addTeamTool(readDocument)
      else rt.teamTools.push(readDocument)
    } else if (!want && have) {
      if (typeof rt.removeTeamTool === 'function') rt.removeTeamTool('read_document')
      else {
        const at = rt.teamTools.findIndex(tool => tool.name === 'read_document')
        if (at !== -1) rt.teamTools.splice(at, 1)
      }
    }
  }

  async function servicesStatus() {
    const key = await refreshAsrKey()
    const prefs = servicePrefs(rt)
    const speechService = ctx.get?.('speechToText') !== undefined
    // A refusal belongs to the credential it was seen on. A different one resolves to a
    // different ref and starts clean; the same ref keeps it until a retry.
    if (lastKeyFailure !== undefined && lastKeyFailure.ref !== key.ref) lastKeyFailure = undefined
    return {
      endpoint: OFFICIAL_ORIGIN,
      key,
      ocr: {
        supported: true,
        enabled: prefs.ocr,
        configured: key.configured,
        reason: key.configured !== true ? (key.reason ?? `The DeepSeek API key (${key.ref}) is not set`) : undefined,
      },
      tts: {
        supported: true,
        enabled: prefs.tts === 'deepseek',
        configured: key.configured === true,
        // Ready is what the pane may act on: the preference names the paid voice and
        // the key behind it resolves. Anything less reads as system, with a reason.
        ready: prefs.tts === 'deepseek' && key.configured === true && lastKeyFailure === undefined,
        voices: [...TTS_VOICES],
        reason: key.configured !== true ? (key.reason ?? `The DeepSeek API key (${key.ref}) is not set`)
          : lastKeyFailure?.kind === 'auth' ? 'The DeepSeek API did not accept this key. Set a working key under Settings → Models, then retry.'
            : lastKeyFailure?.kind === 'balance' ? 'The DeepSeek balance is not enough for speech synthesis. Top it up, then retry.'
              : undefined,
      },
      // Voice input rides DSH's own speech-to-text seam. When the host has no such
      // service the provider is never registered, and that is what this says — the
      // code is here, the service is not.
      speech: {
        registered: asrRegistration === 'registered',
        providerId: ASR_PROVIDER_ID,
        configured: key.configured,
        ready: asrRegistration === 'registered' && key.configured === true && asrReady === true,
        reason: speechService === false ? 'This DSH has no speech-to-text service (voice input is not mounted)'
          : asrRegistration === 'pending' ? 'The speech provider is registering'
            : asrRegistration === 'registered'
              ? (key.configured !== true ? (key.reason ?? `The DeepSeek API key (${key.ref}) is not set`) : undefined)
              : asrRegistration,
      },
      preferences: prefs,
    }
  }

  async function updateServices(body) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw invalid('DeepSeek services config must be an object')
    }
    const previous = own(rt.state.prefs, 'deepseekServices')
    const current = previous ?? {}
    const next = { ...current }
    if (Object.hasOwn(body, 'ocr')) {
      if (body.ocr === null) delete next.ocr
      else if (body.ocr === true || body.ocr === false) next.ocr = body.ocr
      else throw invalid('ocr must be true, false or null')
    }
    if (Object.hasOwn(body, 'tts')) {
      if (body.tts === null) delete next.tts
      else if (body.tts === 'deepseek' || body.tts === 'system') next.tts = body.tts
      else throw invalid('tts must be "deepseek", "system" or null')
    }
    if (Object.hasOwn(body, 'voice')) {
      if (body.voice === null) delete next.voice
      else if (TTS_VOICES.includes(body.voice)) next.voice = body.voice
      else throw invalid(`voice must be ${TTS_VOICES.join(' or ')} or null`)
    }
    const cleaned = normalizeServices(next)
    if (Object.keys(cleaned).length === 0) delete rt.state.prefs.deepseekServices
    else rt.state.prefs.deepseekServices = cleaned
    try {
      await rt.save()
      // Changing the preference is the user acting on the refusal: give them a fresh try.
      lastKeyFailure = undefined
    } catch (error) {
      if (previous === undefined) delete rt.state.prefs.deepseekServices
      else rt.state.prefs.deepseekServices = previous
      throw error
    }
    syncOcrTool()
    return servicesStatus()
  }

  async function deepseekEndpoint(endpoint, body, signal) {
    await rt.load()
    syncOcrTool()
    switch (endpoint) {
      case 'deepseek-services': return servicesStatus()
      case 'deepseek-services-retry': return retryServices()
      case 'deepseek-services-config': return updateServices(body ?? {})
      case 'deepseek-synthesize': return synthesize(body, signal)
      default:
        throw invalid(`Unknown endpoint ${endpoint}`)
    }
  }

  syncOcrTool()
  // Load after the rest of the plugin has installed: store.adopt needs groups'
  // keepGroupLine, which this module precedes in MODULES. A microtask waits
  // until createRuntime's loop (and its post-loop sync) has finished.
  queueMicrotask(() => {
    void Promise.resolve(rt.load?.()).then(() => { syncOcrTool() }).catch(() => {})
  })

  Object.assign(rt, { servicesStatus, deepseekEndpoint, servicePrefs: () => servicePrefs(rt), syncDeepseekTools: syncOcrTool })
}
