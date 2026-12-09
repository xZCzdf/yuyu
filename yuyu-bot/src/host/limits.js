import { statSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export const DEFAULT_GROUP_LIMITS = Object.freeze({
  rpm: 12,
  pingPong: 8,
  consecutive: 50,
  pairDaily: 100,
})

const LIMIT_KEYS = ['rpm', 'pingPong', 'consecutive', 'pairDaily']
const limitCache = new Map()

export function groupLimitsPath(dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(dshHome, 'bot', 'group-limits.json')
}

function normalizeLimitValue(raw, fallback) {
  if (raw === -1) return -1
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw
  return fallback
}

export function normalizeGroupLimits(raw) {
  if (!raw || typeof raw !== 'object') return DEFAULT_GROUP_LIMITS
  const out = {}
  for (const key of LIMIT_KEYS) {
    out[key] = normalizeLimitValue(raw[key], DEFAULT_GROUP_LIMITS[key])
  }
  return Object.freeze(out)
}

export function getGroupLimits(overrideConfig) {
  if (overrideConfig !== undefined) return normalizeGroupLimits(overrideConfig)
  const filePath = groupLimitsPath()
  let mtimeMs
  try {
    mtimeMs = statSync(filePath).mtimeMs
  } catch {
    limitCache.delete(filePath)
    return DEFAULT_GROUP_LIMITS
  }
  const cached = limitCache.get(filePath)
  if (cached && cached.mtimeMs === mtimeMs) return cached.limits
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const limits = normalizeGroupLimits(parsed)
    limitCache.set(filePath, { mtimeMs, limits })
    return limits
  } catch (err) {
    console.warn('yuyu-bot: failed to parse %s, falling back to default group limits: %s', filePath, err?.message || err)
    limitCache.set(filePath, { mtimeMs, limits: DEFAULT_GROUP_LIMITS })
    return DEFAULT_GROUP_LIMITS
  }
}

export function rejectionLimitText(decision, overrideConfig) {
  if (decision === 'blocked_relay_progress') return '接棒进度已达本轮上限'
  const limits = getGroupLimits(overrideConfig)
  if (decision === 'blocked_rpm') {
    return limits.rpm === -1 ? '本次会话未设置上限' : `同一发送者 60 秒内最多 ${limits.rpm} 条`
  }
  if (decision === 'blocked_ping_pong') {
    return limits.pingPong === -1 ? '本次会话未设置上限' : `同一对连续交替互 @ 最多 ${limits.pingPong} 条`
  }
  if (decision === 'blocked_consecutive') {
    return limits.consecutive === -1 ? '本次会话未设置上限' : `无人插话时最多连续互 @ ${limits.consecutive} 条`
  }
  if (decision === 'blocked_pair_daily') {
    return limits.pairDaily === -1 ? '本次会话未设置上限' : `同一对 24 小时内最多 ${limits.pairDaily} 条`
  }
  return ''
}

// Keep the state in the caller's room bucket. The lower edge of each window is exclusive.
export function hitBucket(key, now) {
  while (key.length > 0 && key[0] <= now - MINUTE) key.shift()
  key.push(now)
  return key.length
}

// A new direction starts at one; it continues only after the opposite direction.
export function pairPingPong(a, b, now, previous) {
  return {
    sender: a,
    dest: b,
    time: now,
    count: previous?.sender === b && previous.dest === a ? previous.count + 1 : 1,
  }
}

// buckets belongs to one room. Its optional verifyDispatchBinding adapter must use
// the host's room and dispatch reference, with sender and dest from host routing.
export function decide({ kind, sender, dest, now, buckets, limits: overrideLimits }) {
  // Routing supplies the sender; only host-generated system messages have none.
  if (kind === 'system' && sender == null) {
    const system = buckets.system ??= []
    while (system.length > 0 && system[0] <= now - MINUTE) system.shift()
    // The gateway can fold every excess message into the same overflow summary.
    if (system.length >= 6) return { decision: 'allow', allow: true, merged: true }
    system.push(now)
    return { decision: 'allow', allow: true }
  }

  const limits = getGroupLimits(overrideLimits)

  const minute = buckets.minute ??= new Map()
  if (!minute.has(sender)) minute.set(sender, [])
  // Record every attempt before any rejection, including attempts already over the cap.
  if (hitBucket(minute.get(sender), now) > limits.rpm && limits.rpm !== -1) {
    return { decision: 'blocked_rpm', allow: false }
  }

  if ((kind === 'dispatch' || kind === 'receipt') &&
    buckets.verifyDispatchBinding?.(sender, dest) === kind) {
    buckets.pair = undefined
    return { decision: 'allow', allow: true }
  }
  if (sender == null || dest == null || sender === dest) {
    buckets.pair = undefined
    return { decision: 'allow', allow: true }
  }

  const nextPair = pairPingPong(sender, dest, now, buckets.pair)
  const consecutive = buckets.consecutive ?? 0
  const override = buckets.overrideQuota ?? 0
  const exceedsPair = limits.pingPong !== -1 && nextPair.count > limits.pingPong
  const exceedsConsecutive = limits.consecutive !== -1 && consecutive >= limits.consecutive

  if (override <= 0 && (exceedsPair || exceedsConsecutive)) {
    // Keep the attempted direction without charging the delivery counters.
    buckets.pair = nextPair
    return { decision: exceedsPair ? 'blocked_ping_pong' : 'blocked_consecutive', allow: false }
  }

  const daily = buckets.daily ??= new Map()
  const pairKey = JSON.stringify([sender, dest].sort())
  const timestamps = daily.get(pairKey) ?? []
  while (timestamps.length > 0 && timestamps[0] <= now - DAY) timestamps.shift()
  // Each pair may post pairDaily ordinary messages per 24 hours; block the next.
  if (limits.pairDaily !== -1 && timestamps.length >= limits.pairDaily) {
    return { decision: 'blocked_pair_daily', allow: false }
  }

  timestamps.push(now)
  daily.set(pairKey, timestamps)
  buckets.pair = nextPair
  buckets.consecutive = consecutive + 1
  if (exceedsPair || exceedsConsecutive) buckets.overrideQuota = override - 1
  return { decision: 'allow', allow: true }
}

// A direct recipient and a member it calls share the same relay root, but have
// separate allowances. Final answers and ordinary group work use existing limits.
export const relayProgressLimit = direct => direct ? 3 : 1
