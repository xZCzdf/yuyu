// Approvals. A member's group Session is hidden, so DSH's approval card never shows
// there and the turn would wait forever: DS Bot answers those requests itself, from
// the group chat. A Bot's own chat keeps DSH's card, but DS Bot can answer those too
// (IM chats, the phone app): the request is raced — whichever side answers first wins,
// and the other card withdraws.
import { randomUUID } from 'node:crypto'
import { groupDecisionId, groupTaskFor, releaseHumanWait } from './group-questions.js'

const OUTCOMES = new Map([['allow', 'allowed-once'], ['reject', 'rejected']])
const APPROVAL_BOOK = 'group-approval-lifecycle'
const terminalOf = outcome => outcome === 'allowed-once' ? 'granted' : outcome === 'rejected' ? 'denied' : 'cancelled'

export function install(rt) {
  const { ctx } = rt
  /** @type {Map<string, {id:string, sessionId:string, botId:string, roomId?:string, tool:string, reason:string, detail:{text?:string, code?:string}, at:number, answer?:(outcome:string)=>void}>} */
  const pending = new Map()
  const approvalListeners = new Set()
  const onApproval = (listener) => {
    approvalListeners.add(listener)
    return () => approvalListeners.delete(listener)
  }
  const emit = (kind, data) => {
    for (const listener of approvalListeners) {
      try { listener(kind, data) } catch (error) { rt.warn('yuyu-bot: approval listener failed: %s', error) }
    }
  }

  function persist(entry, status) {
    const { id, sessionId, botId, roomId, question_id, task_id, deadline } = entry
    rt.ledger.append(APPROVAL_BOOK, {
      id, sessionId, botId, question_id, deadline, status,
      ...(roomId === undefined ? {} : { roomId }),
      ...(task_id === undefined ? {} : {
        task_id, room_id: entry.room_id, goal_id: entry.goal_id,
        stage_id: entry.stage_id, task_evidence_ref: entry.task_evidence_ref, task_round: entry.task_round,
      }),
      time: Date.now(),
    })
    return rt.ledger.written(APPROVAL_BOOK)
  }

  function announce(entry, status) {
    const room = rt.roomOf(entry.roomId)
    if (room === undefined) return
    const text = status === 'expired_denied'
      ? `系统回执：提问 #${entry.question_id} 审批超时，已按拒绝处理。`
      : `系统回执：提问 #${entry.question_id} 原申请已随重启失效，请重新申请。`
    rt.logRoom(room, { who: 'Yuyu Bot', kind: 'notice', reason: 'approval-settled', text })
  }

  // The resolver is process-local. Restored pending records can only be cancelled.
  void rt.load().then(async () => {
    if (rt.readOnly?.() !== undefined) return
    const last = new Map(rt.ledger.records(APPROVAL_BOOK).map(entry => [entry.id, entry]))
    for (const entry of last.values()) {
      if (entry.status !== 'pending' || pending.has(entry.id)) continue
      await persist(entry, 'cancelled')
      if (entry.task_id !== undefined) releaseHumanWait(rt, entry.sessionId, entry)
      announce(entry, 'cancelled')
    }
    void rt.save().catch(() => {})
  }).catch(error => rt.warn('yuyu-bot: failed to close restored approvals: %s', error))

  // Ahead of DSH's own answerer, which would hold a hidden Session's request unseen.
  ctx.on('approval/request', (request, next) => {
    const sessionId = request.agent?.session?.id ?? request.agent?.id
    const owner = sessionId === undefined ? undefined : rt.groupOwners.get(sessionId)
    const botId = owner?.botId ?? (sessionId === undefined ? undefined : rt.chatOwners.get(sessionId))
    if (botId === undefined) return next()
    const id = randomUUID()
    const room = rt.roomOf(owner?.roomId)
    const bound = owner === undefined ? undefined : groupTaskFor(rt, sessionId)
    const proposed = rt.config?.groupApprovalTimeoutSec
    const timeout_sec = Number.isInteger(proposed) && proposed >= 10 && proposed <= 3600 ? proposed : 600
    const at = Date.now()
    const entry = {
      id, sessionId, botId, kind: 'approval', status: 'pending',
      question_id: room === undefined ? id : groupDecisionId(room),
      timeout_sec, at, deadline: at + timeout_sec * 1000,
      ...(owner ? { roomId: owner.roomId } : {}),
      ...(bound?.ref ?? {}),
      tool: String(request.toolName ?? ''),
      reason: String(request.reason ?? '').slice(0, 500),
      detail: rt.callDetail?.(sessionId, request.callId) ?? {},
    }
    const original = request.signal
    const linked = owner === undefined ? new AbortController() : undefined
    if (linked !== undefined) request.signal = linked.signal
    return new Promise((resolve, reject) => {
      const cancel = () => complete('cancelled')
      let timer
      async function complete(outcome, error) {
        if (entry.status !== 'pending') return entry.status
        const stale = bound !== undefined && groupTaskFor(rt, sessionId, entry) === undefined
        const expired = Date.now() >= entry.deadline
        let status = expired ? 'expired_denied' : stale ? 'cancelled' : terminalOf(outcome)
        entry.status = status
        pending.delete(id)
        clearTimeout(timer)
        original?.removeEventListener('abort', cancel)
        if (bound !== undefined) releaseHumanWait(rt, sessionId, entry)
        let persisted = false
        try {
          if (rt.readOnly?.() !== undefined) throw new Error('approval ledger is read-only')
          await persist(entry, status)
          persisted = true
        } catch (failure) {
          status = 'cancelled'
          entry.status = status
          rt.warn('yuyu-bot: approval %s could not be recorded: %s', id, failure)
        }
        if (![...pending.values()].some(other => other.sessionId === sessionId)) rt.noteApproval?.(sessionId, undefined)
        const resolved = status === 'expired_denied' ? 'rejected'
          : status === 'cancelled' ? (persisted && !stale && outcome === 'unavailable' ? 'unavailable' : 'cancelled')
            : outcome
        emit('settled', { id, outcome: resolved, status })
        if (status === 'expired_denied') announce(entry, status)
        void rt.save().catch(() => {})
        if (linked !== undefined) {
          linked.abort()
          if (request.signal === linked.signal) request.signal = original
        }
        if (error !== undefined && !expired && !stale) reject(error)
        else resolve(resolved)
        return status
      }

      entry.answer = complete
      pending.set(id, entry)
      if (bound !== undefined) bound.task.waiting_human = true
      void persist(entry, 'pending').catch(() => complete('cancelled'))
      void rt.save().catch(() => {})
      timer = setTimeout(() => complete('rejected'), Math.max(0, entry.deadline - Date.now()))
      timer.unref?.()
      if (original?.aborted) { cancel(); return }
      original?.addEventListener('abort', cancel, { once: true })
      rt.noteApproval?.(sessionId, { tool: entry.tool, reason: entry.reason.slice(0, 200) })
      rt.approvalWaiting?.(entry)
      const { answer, ...view } = entry
      emit('open', { ...view, answerable: true })
      if (owner === undefined) {
        Promise.resolve().then(next).then(complete, error => complete('cancelled', error))
      } else rt.yieldRoomTurn?.(sessionId)
    })
  }, { prepend: true })

  const approvalsView = () => [...pending.values()].map(({ answer, ...entry }) => ({ ...entry, answerable: true }))
  const waitsForApproval = sessionId => [...pending.values()].some(entry => entry.sessionId === sessionId)
  const staleApproval = status => Object.assign(new Error(status === 'expired_denied'
    ? '该审批已超时关闭'
    : status === 'cancelled' ? '该申请已失效，请重新申请' : 'This approval is no longer open'), { code: 'bot/stale' })

  async function answerApproval(id, choice) {
    const ref = String(id ?? '')
    const entry = pending.get(ref)
    if (entry === undefined) throw staleApproval(rt.ledger.records(APPROVAL_BOOK).findLast(record => record.id === ref)?.status)
    const outcome = OUTCOMES.get(choice)
    if (outcome === undefined) throw Object.assign(new Error('Choose allow or reject'), { code: 'bot/invalid' })
    const status = await entry.answer(outcome)
    if (status === 'expired_denied' || status === 'cancelled') throw staleApproval(status)
  }

  // A group Session that leaves its group has no card left to answer from.
  const cancelApprovals = (sessionId) => {
    for (const entry of pending.values()) {
      if (entry.sessionId === sessionId) entry.answer?.('cancelled')
    }
  }

  ctx.effect(() => () => {
    for (const entry of pending.values()) entry.answer('cancelled')
  }, 'yuyu-bot: pending approvals')
  const hasBoundApproval = (sessionId, binding) => [...pending.values()].some(entry =>
    entry.sessionId === sessionId && entry.task_id === binding.task_id &&
    groupTaskFor(rt, sessionId, entry) !== undefined)
  Object.assign(rt, { hasBoundApproval, approvalsView, waitsForApproval, answerApproval, cancelApprovals, onApproval })
}
