// A hidden member Session is the authority for which stage task a card belongs to.
export function groupTaskFor(rt, sessionId, binding) {
  const owner = rt.groupOwners.get(sessionId)
  const room = rt.roomOf(owner?.roomId)
  const goal = room?.goal
  const stage = goal?.stages?.[goal.current]
  if (goal?.status !== 'active' || !room.members.includes(owner.botId) || room.sessions?.[owner.botId] !== sessionId) return
  const task = stage?.tasks?.find(item => item.botId === owner.botId && item.status === 'working')
  if (task === undefined) return
  const ref = {
    room_id: room.id, goal_id: goal.id, stage_id: stage.id, task_id: task.id,
    task_evidence_ref: task.source_message_ref ?? null,
    task_round: task.task_round ?? 0,
  }
  if (binding !== undefined && Object.keys(ref).some(key => ref[key] !== (key === 'task_round' ? binding[key] ?? 0 : binding[key]))) return
  return { room, task, ref }
}

export function groupDecisionId(room) {
  room.questionSequence = (room.questionSequence ?? 0) + 1
  return `Q-${room.questionSequence}`
}

export function releaseHumanWait(rt, sessionId, card) {
  const bound = groupTaskFor(rt, sessionId, card)
  if (bound === undefined) return
  const question = rt.state?.questions?.[sessionId]
  const waiting = (question?.status === 'pending' || question?.status === 'answering') &&
    groupTaskFor(rt, sessionId, question) !== undefined
  bound.task.waiting_human = Boolean(waiting || rt.hasBoundApproval?.(sessionId, card))
}
