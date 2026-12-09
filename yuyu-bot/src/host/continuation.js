// 7.0 Mechanism 2: Bounded auto-continuation gate on host max-tokens end state.
// Never mutates frozen host messages: each continuation emits a new message UUID
// linked via continuationOf / prevMessageId / chunkIndex / maxChunks.
import { randomUUID } from 'node:crypto'
import {
  CONTINUATION_ANCHOR_CHARS,
  CONTINUATION_OVERLAP_MIN,
  MAX_AUTO_CONTINUE,
  MAX_AUTO_CONTINUE_HARD_CAP,
} from './constants.js'

export function clampMaxAutoContinue(value = MAX_AUTO_CONTINUE) {
  const n = Number.isInteger(value) ? value : MAX_AUTO_CONTINUE
  if (n < 0) return 0
  return Math.min(n, MAX_AUTO_CONTINUE_HARD_CAP)
}

export function shouldAutoContinue({
  endState,
  count = 0,
  maxAutoContinue = MAX_AUTO_CONTINUE,
  stopped = false,
  autoContinueEnabled = true,
} = {}) {
  const cap = clampMaxAutoContinue(maxAutoContinue)
  if (endState?.state !== 'max-tokens') {
    return { allow: false, reason: 'not_max_tokens', fallbackManual: false, cap }
  }
  if (endState.wroteNothing === true) {
    return { allow: false, reason: 'wrote_nothing', fallbackManual: true, cap }
  }
  if (!autoContinueEnabled) {
    return { allow: false, reason: 'disabled', fallbackManual: true, cap }
  }
  if (stopped === true) {
    return { allow: false, reason: 'user_stopped', fallbackManual: true, cap }
  }
  if (count >= cap) {
    return { allow: false, reason: 'cap_reached', fallbackManual: true, cap }
  }
  return {
    allow: true,
    reason: 'auto_continue',
    fallbackManual: false,
    cap,
    nextAutoCount: count + 1,
    chunkIndex: count + 2,
    maxChunks: cap + 1,
  }
}

export function extractTailAnchor(text, maxChars = CONTINUATION_ANCHOR_CHARS) {
  const s = typeof text === 'string' ? text : ''
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : CONTINUATION_ANCHOR_CHARS
  if (s.length <= limit) return s
  return s.slice(s.length - limit)
}

// Trim longest suffix-of-prev matching prefix-of-next when overlap >= minOverlap chars.
export function dedupeContinuationOverlap(prevText, nextText, minOverlap = CONTINUATION_OVERLAP_MIN) {
  const prev = typeof prevText === 'string' ? prevText : ''
  const next = typeof nextText === 'string' ? nextText : ''
  const threshold = Number.isInteger(minOverlap) && minOverlap > 0 ? minOverlap : CONTINUATION_OVERLAP_MIN
  if (prev.length < threshold || next.length < threshold) {
    return { text: next, overlapLen: 0, trimmed: false }
  }
  const maxCheck = Math.min(prev.length, next.length, CONTINUATION_ANCHOR_CHARS * 2)
  let best = 0
  for (let len = maxCheck; len >= threshold; len -= 1) {
    if (prev.endsWith(next.slice(0, len))) {
      best = len
      break
    }
  }
  if (best < threshold) return { text: next, overlapLen: 0, trimmed: false }
  return {
    text: next.slice(best),
    overlapLen: best,
    trimmed: true,
  }
}

export function createContinuationPointer({
  rootMessageId,
  prevMessageId,
  chunkIndex,
  maxChunks,
  overlapLen = 0,
  messageId = randomUUID(),
}) {
  return Object.freeze({
    messageId,
    continuationOf: rootMessageId,
    prevMessageId: prevMessageId ?? rootMessageId,
    chunkIndex,
    maxChunks,
    overlapLen,
  })
}

export function buildContinuationPrompt(prevText, {
  chunkIndex = 2,
  maxChunks = MAX_AUTO_CONTINUE + 1,
  anchorChars = CONTINUATION_ANCHOR_CHARS,
} = {}) {
  const anchor = extractTailAnchor(prevText, anchorChars)
  return [
    `[自动续写 ${chunkIndex}/${maxChunks}] 上一轮回复在输出上限处截断，请紧接以下末尾锚点继续输出剩余内容，禁止重复前文：`,
    '<<<TAIL_ANCHOR>>>',
    anchor,
    '<<<END_TAIL_ANCHOR>>>',
  ].join('\n')
}

export function createContinuationGuard({
  maxAutoContinue = MAX_AUTO_CONTINUE,
  anchorChars = CONTINUATION_ANCHOR_CHARS,
  minOverlap = CONTINUATION_OVERLAP_MIN,
  onDispatch,
} = {}) {
  const sessions = new Map()

  function getChain(sessionId) {
    return sessions.get(sessionId) ?? null
  }

  function reset(sessionId) {
    sessions.delete(sessionId)
    return { reset: true, sessionId }
  }

  function stop(sessionId) {
    const chain = sessions.get(sessionId) ?? {
      rootMessageId: null,
      prevMessageId: null,
      prevText: '',
      autoCount: 0,
      stopped: true,
      active: false,
      maxAutoContinue: clampMaxAutoContinue(maxAutoContinue),
    }
    chain.stopped = true
    chain.active = false
    sessions.set(sessionId, chain)
    return { stopped: true, sessionId, autoCount: chain.autoCount }
  }

  function onTurnEnd(sessionId, {
    endState,
    messageId,
    text = '',
    maxAutoContinue: overrideMax,
    autoContinueEnabled = true,
  } = {}) {
    const state = endState?.state ?? 'stop'
    if (state === 'stop' || state === 'aborted' || state === 'error') {
      sessions.delete(sessionId)
      return { action: 'reset', state, fallbackManual: false }
    }
    if (state === 'tool-calls') {
      return { action: 'noop', state, fallbackManual: false }
    }
    const existing = sessions.get(sessionId)
    const cap = clampMaxAutoContinue(overrideMax ?? existing?.maxAutoContinue ?? maxAutoContinue)
    const rootMessageId = existing?.rootMessageId ?? messageId ?? randomUUID()
    const prevMessageId = messageId ?? existing?.prevMessageId ?? rootMessageId
    const chain = existing ?? {
      rootMessageId,
      prevMessageId,
      prevText: '',
      autoCount: 0,
      stopped: false,
      active: false,
      maxAutoContinue: cap,
    }
    chain.rootMessageId = rootMessageId
    chain.prevMessageId = prevMessageId
    chain.prevText = typeof text === 'string' ? text : ''
    chain.maxAutoContinue = cap
    sessions.set(sessionId, chain)

    const decision = shouldAutoContinue({
      endState,
      count: chain.autoCount,
      maxAutoContinue: cap,
      stopped: chain.stopped,
      autoContinueEnabled,
    })
    if (!decision.allow) {
      chain.active = false
      return {
        action: 'halt',
        state: 'max-tokens',
        reason: decision.reason,
        fallbackManual: decision.fallbackManual,
        rootMessageId: chain.rootMessageId,
        prevMessageId: chain.prevMessageId,
        autoCount: chain.autoCount,
        maxAutoContinue: decision.cap,
      }
    }

    chain.autoCount = decision.nextAutoCount
    chain.active = true
    const anchor = extractTailAnchor(chain.prevText, anchorChars)
    const prompt = buildContinuationPrompt(chain.prevText, {
      chunkIndex: decision.chunkIndex,
      maxChunks: decision.maxChunks,
      anchorChars,
    })
    const pointer = createContinuationPointer({
      rootMessageId: chain.rootMessageId,
      prevMessageId: chain.prevMessageId,
      chunkIndex: decision.chunkIndex,
      maxChunks: decision.maxChunks,
    })
    chain.prevMessageId = pointer.messageId
    onDispatch?.({ sessionId, pointer, prompt, anchor, autoCount: chain.autoCount, maxAutoContinue: decision.cap })
    return {
      action: 'continue',
      state: 'max-tokens',
      pointer,
      prompt,
      anchor,
      autoCount: chain.autoCount,
      maxAutoContinue: decision.cap,
      chunkIndex: decision.chunkIndex,
      maxChunks: decision.maxChunks,
    }
  }

  function createContinuedMessage({ prevMessage, nextText, chunkIndex, maxChunks, messageId = randomUUID() }) {
    const prevText = typeof prevMessage?.text === 'string' ? prevMessage.text : ''
    const rootId = prevMessage?.continuationOf ?? prevMessage?.id ?? randomUUID()
    const prevId = prevMessage?.id ?? rootId
    const deduped = dedupeContinuationOverlap(prevText, nextText, minOverlap)
    const pointer = createContinuationPointer({
      rootMessageId: rootId,
      prevMessageId: prevId,
      chunkIndex,
      maxChunks,
      overlapLen: deduped.overlapLen,
      messageId,
    })
    return {
      id: pointer.messageId,
      continuationOf: pointer.continuationOf,
      prevMessageId: pointer.prevMessageId,
      chunkIndex: pointer.chunkIndex,
      maxChunks: pointer.maxChunks,
      text: deduped.text,
      overlapLen: deduped.overlapLen,
      trimmed: deduped.trimmed,
    }
  }

  function status(sessionId) {
    const chain = getChain(sessionId)
    if (!chain) return null
    return {
      rootMessageId: chain.rootMessageId,
      prevMessageId: chain.prevMessageId,
      autoCount: chain.autoCount,
      maxAutoContinue: chain.maxAutoContinue,
      stopped: chain.stopped,
      active: chain.active,
    }
  }

  return {
    onTurnEnd,
    stop,
    reset,
    status,
    createContinuedMessage,
    dedupeContinuationOverlap: (a, b) => dedupeContinuationOverlap(a, b, minOverlap),
  }
}


// Real host continuation submission: submits a brand-new turn via rt.deliver carrying
// continuationOf / prevMessageId / chunkIndex / maxChunks without mutating the original message.
export async function submitContinuationTurn(rt, { sessionId, ownerId, info, decision }) {
  if (!decision || decision.action !== 'continue' || !decision.pointer) return { submitted: false, reason: 'not-continuable' }
  const toId = ownerId ?? rt.selfOf?.(sessionId) ?? info?.toId
  if (!toId || typeof rt.deliver !== 'function') return { submitted: false, reason: 'no-deliver-target' }
  const pointer = decision.pointer
  const delivered = await rt.deliver({
    toId,
    sessionId,
    role: 'continue',
    text: decision.prompt,
    replyTo: pointer.prevMessageId,
    exchangeId: pointer.messageId,
    continuation: {
      continuationOf: pointer.continuationOf,
      prevMessageId: pointer.prevMessageId,
      chunkIndex: pointer.chunkIndex,
      maxChunks: pointer.maxChunks,
    },
  })
  return { submitted: true, toId, pointer, delivered }
}

export function install(rt) {
  const configured = rt.config?.maxAutoContinue
  const guard = createContinuationGuard({
    maxAutoContinue: configured === undefined ? MAX_AUTO_CONTINUE : configured,
  })
  rt.continuation = guard
  rt.stopAutoContinue = sessionId => guard.stop(sessionId)
  rt.dedupeContinuationOverlap = dedupeContinuationOverlap
}
