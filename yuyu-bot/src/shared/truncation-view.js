// Pure 5-state turn-end classification & presentation models for 7.0 truncation mechanisms.
// Strict 5-state host contract (typert.host.js:351-356):
// stop | tool-calls | max-tokens | aborted | error.

export const HOST_END_REASONS = Object.freeze(['stop', 'tool-calls', 'max-tokens', 'aborted', 'error'])

export function normalizeTurnFailure(error) {
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'UNKNOWN'
  const message = code === 'AUTH' || typeof error?.message !== 'string' ? '' : error.message.trim().slice(0, 500)
  return {
    code,
    message,
    ...(typeof error?.status === 'number' ? { status: error.status } : {}),
    ...(typeof error?.requestId === 'string' ? { requestId: error.requestId } : {}),
  }
}

export function classifyTurnEndReason(reason, { wroteText = true, failureFormatter = normalizeTurnFailure } = {}) {
  const kind = typeof reason?.kind === 'string' ? reason.kind : 'stop'
  if (kind === 'max-tokens') {
    const wroteNothing = !wroteText
    return {
      state: 'max-tokens',
      continuable: true,
      showContinueButton: true,
      wroteNothing,
      label: wroteNothing ? '输出达到上限，未产出内容' : '回复因输出上限中断',
    }
  }
  if (kind === 'aborted') {
    return {
      state: 'aborted',
      continuable: false,
      showContinueButton: false,
      wroteNothing: !wroteText,
      label: '已中止生成',
    }
  }
  if (kind === 'error') {
    return {
      state: 'error',
      continuable: false,
      showContinueButton: false,
      wroteNothing: !wroteText,
      failure: failureFormatter(reason?.error),
      label: '生成失败',
    }
  }
  if (kind === 'tool-calls') {
    return {
      state: 'tool-calls',
      continuable: false,
      showContinueButton: false,
      wroteNothing: false,
      label: '',
    }
  }
  return {
    state: 'stop',
    continuable: false,
    showContinueButton: false,
    wroteNothing: false,
    label: '',
  }
}

export function turnEndBannerOf(endState) {
  const state = endState?.state
  if (state === 'stop' || state === 'tool-calls' || !state) return null
  if (state === 'max-tokens') {
    return {
      state: 'max-tokens',
      tone: 'warn',
      text: endState.wroteNothing ? '输出达到上限，未产出内容' : '回复因输出上限中断',
      showContinue: true,
      continueLabel: '继续生成',
    }
  }
  if (state === 'aborted') {
    return {
      state: 'aborted',
      tone: 'muted',
      text: '已中止生成',
      showContinue: false,
    }
  }
  if (state === 'error') {
    const f = endState.failure ?? {}
    return {
      state: 'error',
      tone: 'danger',
      text: f.message ? `生成失败：${f.message}` : '生成失败',
      showContinue: false,
      failure: {
        code: f.code ?? 'UNKNOWN',
        ...(f.status !== undefined ? { status: f.status } : {}),
        ...(f.message ? { message: f.message } : {}),
        ...(f.requestId ? { requestId: f.requestId } : {}),
      },
    }
  }
  return null
}

export function readingEndStatusOf(endState) {
  const state = endState?.state ?? 'stop'
  if (state === 'max-tokens') {
    return { state, showContinue: true, label: endState?.wroteNothing ? '输出达上限（空内容）' : '输出达上限' }
  }
  if (state === 'aborted') {
    return { state, showContinue: false, label: '已中止生成' }
  }
  if (state === 'error') {
    return { state, showContinue: false, label: '生成失败', failure: endState?.failure ?? null }
  }
  return { state: state === 'tool-calls' ? 'tool-calls' : 'stop', showContinue: false, label: '' }
}

// Pure client visual stitching: merges sequential continuation chunks sharing
// continuationOf === root.id into a display model WITHOUT mutating any input message.
export function stitchContinuationMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const result = []
  const byRoot = new Map()
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    const rootId = typeof msg.continuationOf === 'string' && msg.continuationOf !== '' ? msg.continuationOf : null
    if (rootId !== null && byRoot.has(rootId)) {
      const group = byRoot.get(rootId)
      const nextChunks = [...group.chunks, msg]
      const maxChunks = typeof msg.maxChunks === 'number' ? msg.maxChunks : Math.max(group.maxChunks, nextChunks.length)
      const chunkIndex = typeof msg.chunkIndex === 'number' ? msg.chunkIndex : nextChunks.length
      const stitched = {
        ...group,
        chunks: nextChunks,
        chunkCount: nextChunks.length,
        chunkIndex,
        maxChunks,
        isStitched: true,
        chunkBadge: `续写 ${chunkIndex}/${maxChunks}`,
        stitchedText: nextChunks.map(c => (typeof c.text === 'string' ? c.text : '')).join(''),
      }
      byRoot.set(rootId, stitched)
      result[group._index] = stitched
    } else {
      const entry = {
        ...msg,
        chunks: [msg],
        chunkCount: 1,
        chunkIndex: 1,
        maxChunks: typeof msg.maxChunks === 'number' ? msg.maxChunks : 1,
        isStitched: false,
        chunkBadge: '',
        stitchedText: typeof msg.text === 'string' ? msg.text : '',
        _index: result.length,
      }
      if (typeof msg.id === 'string' && msg.id !== '') byRoot.set(msg.id, entry)
      result.push(entry)
    }
  }
  return result.map(({ _index, ...item }) => item)
}

// Controls for active auto-continue vs cap/stop fallback to manual continue.
export function continuationControlsOf({
  autoContinueActive = false,
  autoCount = 0,
  maxAutoContinue = 2,
  endState,
  stopped = false,
} = {}) {
  const state = endState?.state ?? 'stop'
  if (autoContinueActive && !stopped) {
    return {
      showStopAuto: true,
      stopLabel: '停止自动续写',
      showManualContinue: false,
      manualLabel: '继续生成',
      badge: `自动续写中 (${Math.min(autoCount + 1, maxAutoContinue + 1)}/${maxAutoContinue + 1})`,
    }
  }
  const canManual = state === 'max-tokens'
  const capped = canManual && autoCount >= maxAutoContinue
  return {
    showStopAuto: false,
    stopLabel: '停止自动续写',
    showManualContinue: canManual,
    manualLabel: '继续生成',
    badge: stopped && canManual ? '已停止自动续写' : capped ? `已达自动续写上限 (${autoCount}/${maxAutoContinue})` : '',
  }
}

// 7.0 Mechanism 3: Offload reply card view-model & one-click inline expand helper.
export function createOffloadCardModel(offload, { expanded = false, loadedFullText } = {}) {
  if (!offload || typeof offload !== 'object') return null
  const complete = offload.complete === true
  const completionLabel = complete ? '完整' : '未完成'
  const summary = typeof offload.summary === 'string' ? offload.summary.slice(0, 600) : ''
  if (offload.failed === true) {
    const full = typeof loadedFullText === 'string'
      ? loadedFullText
      : (typeof offload.fullText === 'string' ? offload.fullText : summary)
    return {
      failed: true,
      badge: offload.badge ?? '外置失败',
      errorCode: offload.errorCode ?? 'WRITE_FAILED',
      complete,
      completionLabel,
      summary,
      canExpand: true,
      expanded: expanded === true,
      toggleLabel: expanded === true ? '收起全文' : '展开全文',
      displayText: expanded === true ? full : summary,
      path: null,
      fileUri: null,
      metricsLabel: '',
    }
  }
  const shortSha = typeof offload.sha256 === 'string' ? offload.sha256.slice(0, 12) : ''
  const displayFull = typeof loadedFullText === 'string'
    ? loadedFullText
    : (typeof offload.fullText === 'string' ? offload.fullText : summary)
  return {
    failed: false,
    badge: '',
    complete,
    completionLabel,
    summary,
    canExpand: true,
    expanded: expanded === true,
    toggleLabel: expanded === true ? '收起全文' : '展开全文',
    displayText: expanded === true ? displayFull : summary,
    path: offload.path ?? null,
    fileUri: offload.fileUri ?? (offload.path ? `file://${offload.path}` : null),
    bytes: offload.bytes,
    lf: offload.lf,
    sha256: offload.sha256,
    metricsLabel: `${offload.bytes ?? 0} B · ${offload.lf ?? 0} 行 · sha256:${shortSha}`,
  }
}

export function resolveOffloadDisplay(offload, { expanded = false, loadedFullText } = {}) {
  const model = createOffloadCardModel(offload, { expanded, loadedFullText })
  if (!model) return null
  return {
    expanded: model.expanded,
    text: model.displayText,
    toggleLabel: model.toggleLabel,
    complete: model.complete,
    completionLabel: model.completionLabel,
    failed: model.failed,
    badge: model.badge,
  }
}

export function offloadFileDownloadInfo(offload) {
  if (!offload || offload.failed === true || offload.offloaded !== true || !offload.path) return null
  return {
    path: offload.path,
    fileUri: offload.fileUri ?? `file://${offload.path}`,
    filename: offload.filename ?? 'reply.md',
    bytes: offload.bytes,
    lf: offload.lf,
    sha256: offload.sha256,
  }
}
