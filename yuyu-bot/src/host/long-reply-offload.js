// 7.0 Mechanism 3: Long-reply threshold offload with atomic 0600 writes,
// exact three-number verification (bytes / lf / sha256), and graceful fallback.
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import {
  OFFLOAD_CHAR_THRESHOLD,
  OFFLOAD_LINE_THRESHOLD,
  OFFLOAD_SUMMARY_MAX_CHARS,
} from './constants.js'

export function defaultOffloadRoot({ dshHome } = {}) {
  const base = typeof dshHome === 'string' && dshHome.trim() !== ''
    ? dshHome.trim()
    : (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
      ? process.env.DSH_HOME.trim()
      : join(homedir(), '.dsh'))
  return join(base, 'bot', 'workspace', 'offload')
}

export function sanitizeSegment(value, fallback = 'default') {
  const cleaned = String(value ?? '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 80)
  return cleaned === '' ? fallback : cleaned
}

export function computeFileMetrics(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
  let lf = 0
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) lf += 1
  }
  const sha256 = createHash('sha256').update(buf).digest('hex')
  return {
    bytes: buf.byteLength,
    lf,
    sha256,
  }
}

export function shouldOffloadLongReply({
  text = '',
  endState,
  lineThreshold = OFFLOAD_LINE_THRESHOLD,
  charThreshold = OFFLOAD_CHAR_THRESHOLD,
} = {}) {
  const content = typeof text === 'string' ? text : ''
  // Iron Rule 1: wroteNothing or empty text NEVER offloads (zero empty files).
  if (endState?.wroteNothing === true || content.length === 0) {
    return { offload: false, reason: 'wrote_nothing', lines: 0, chars: 0 }
  }
  const lines = content.split(/\r?\n/).length
  const chars = content.length
  const overLines = lines > lineThreshold
  const overChars = chars > charThreshold
  if (!overLines && !overChars) {
    return { offload: false, reason: 'below_threshold', lines, chars }
  }
  return {
    offload: true,
    reason: overLines && overChars ? 'over_lines_and_chars' : overLines ? 'over_lines' : 'over_chars',
    lines,
    chars,
  }
}

export function buildSummaryExcerpt(text, maxChars = OFFLOAD_SUMMARY_MAX_CHARS) {
  const content = typeof text === 'string' ? text.trim() : ''
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : OFFLOAD_SUMMARY_MAX_CHARS
  if (content.length <= limit) return content
  if (limit <= 1) return content.slice(0, limit)
  return `${content.slice(0, limit - 1)}…`
}

export function formatOffloadContent(text, { endState } = {}) {
  const state = typeof endState?.state === 'string' && endState.state !== '' ? endState.state : 'stop'
  const complete = state === 'stop' || state === 'tool-calls'
  const raw = typeof text === 'string' ? text : ''
  const withHeader = complete ? raw : `> [未完成｜结束原因: ${state}]\n\n${raw}`
  const finalContent = withHeader.endsWith('\n') ? withHeader : `${withHeader}\n`
  return { finalContent, complete, state }
}

function atomicWriteFile0600(targetPath, buffer) {
  const dir = resolve(targetPath, '..')
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}`)
  let fd = null
  try {
    fd = openSync(tmpPath, 'wx', 0o600)
    let offset = 0
    while (offset < buffer.length) {
      const written = writeSync(fd, buffer, offset, buffer.length - offset)
      if (written <= 0) break
      offset += written
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, targetPath)
    chmodSync(targetPath, 0o600)
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore close failure */ }
    }
    try { unlinkSync(tmpPath) } catch { /* ignore cleanup failure */ }
    throw error
  }
}

export function offloadLongReply({
  sessionId = 'session',
  messageId = randomUUID(),
  text = '',
  endState = { state: 'stop' },
  rootDir,
  dshHome,
  lineThreshold = OFFLOAD_LINE_THRESHOLD,
  charThreshold = OFFLOAD_CHAR_THRESHOLD,
  summaryMaxChars = OFFLOAD_SUMMARY_MAX_CHARS,
} = {}) {
  const decision = shouldOffloadLongReply({ text, endState, lineThreshold, charThreshold })
  if (!decision.offload) {
    return {
      offloaded: false,
      failed: false,
      reason: decision.reason,
      lines: decision.lines,
      chars: decision.chars,
    }
  }

  const safeSession = sanitizeSegment(sessionId, 'session')
  const safeMsg = sanitizeSegment(messageId, randomUUID())
  const baseRoot = rootDir ? resolve(rootDir) : defaultOffloadRoot({ dshHome })
  const targetPath = join(baseRoot, safeSession, `${safeMsg}.md`)
  const { finalContent, complete, state } = formatOffloadContent(text, { endState })
  const buf = Buffer.from(finalContent, 'utf8')
  const metrics = computeFileMetrics(buf)
  const summary = buildSummaryExcerpt(text, summaryMaxChars)

  try {
    atomicWriteFile0600(targetPath, buf)
    return {
      offloaded: true,
      failed: false,
      reason: decision.reason,
      path: targetPath,
      fileUri: `file://${targetPath}`,
      filename: basename(targetPath),
      sessionId: safeSession,
      messageId: safeMsg,
      bytes: metrics.bytes,
      lf: metrics.lf,
      sha256: metrics.sha256,
      mode: '0600',
      summary,
      complete,
      completionLabel: complete ? '完整' : '未完成',
      endState: { state, wroteNothing: false },
    }
  } catch (error) {
    return {
      offloaded: false,
      failed: true,
      badge: '外置失败',
      errorCode: typeof error?.code === 'string' ? error.code : 'WRITE_FAILED',
      errorMessage: typeof error?.message === 'string' ? error.message : String(error),
      path: targetPath,
      summary,
      inlineFallbackPreview: summary,
      fullText: text,
      complete,
      completionLabel: complete ? '完整' : '未完成',
      endState: { state, wroteNothing: false },
    }
  }
}

export function readOffloadedReply({ filePath, rootDir, dshHome } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    return { ok: false, errorCode: 'INVALID_PATH', errorMessage: 'Missing offload file path' }
  }
  const baseRoot = resolve(rootDir ? rootDir : defaultOffloadRoot({ dshHome }))
  try {
    const realRoot = realpathSync(baseRoot)
    const realTarget = realpathSync(filePath)
    const rel = relative(realRoot, realTarget)
    if (rel === '' || rel.startsWith('..') || rel.includes('/../') || resolve(realRoot, rel) !== realTarget) {
      return { ok: false, errorCode: 'OUTSIDE_SANDBOX', errorMessage: 'Path escapes offload sandbox root' }
    }
    const buf = readFileSync(realTarget)
    const metrics = computeFileMetrics(buf)
    return {
      ok: true,
      path: realTarget,
      text: buf.toString('utf8'),
      bytes: metrics.bytes,
      lf: metrics.lf,
      sha256: metrics.sha256,
    }
  } catch (error) {
    return {
      ok: false,
      errorCode: typeof error?.code === 'string' ? error.code : 'READ_FAILED',
      errorMessage: typeof error?.message === 'string' ? error.message : String(error),
    }
  }
}

export function install(rt) {
  const defaultRoot = rt.home
    ? join(rt.home, 'workspace', 'offload')
    : defaultOffloadRoot({ dshHome: rt.dshHome })
  rt.offloadRoot = defaultRoot
  rt.shouldOffloadLongReply = shouldOffloadLongReply
  rt.offloadLongReply = opts => offloadLongReply({ rootDir: defaultRoot, ...opts })
  rt.readOffloadedReply = opts => readOffloadedReply({ rootDir: defaultRoot, ...opts })
}
