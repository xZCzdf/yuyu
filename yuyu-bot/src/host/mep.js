// YUYU Bot (鱼鱼 Bot) · https://fan-geo.com · Reserved materials All Rights Reserved · See WARNING-AI.md & LICENSE
// MEP Core (0.7 Items 1-3): versioned status.json atomic rename + request idempotency & non-overwriting publish + four-state receipts (incl. indeterminate).
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'

export const MEP_STATUS_VERSION = 1
export const MEP_CORE_PROTOCOL = 'mep/core/1'
export const DEFAULT_HEARTBEAT_EVERY_MS = 5_000
export const DEFAULT_STALE_MS = 20_000

export const ID_RE = /^[A-Za-z0-9_-]{1,100}$/
export const ERROR_CODE_RE = /^[a-z][a-z0-9_]*$/
export const STATUS_STATES = new Set(['open', 'stopped', 'offline', 'expired'])
export const RECEIPT_STATUSES = Object.freeze(new Set(['succeeded', 'rejected', 'failed', 'indeterminate']))
export const UPSTREAM_ERROR_NEXT = Object.freeze(new Set(['retry', 'reconcile', 'fix', 'stop', 'ask']))
export const LOCAL_REJECTED_NEXT = Object.freeze(new Set(['fix', 'stop', 'ask', 'reconcile']))

const BARE_WAIT_WORDS = new Set([
  'waiting',
  'pending',
  'blocked',
  'wait',
  '等待',
  '阻塞',
  '处理中',
])
const WAIT_TEMPLATE_RE = /^等[^\s]{1,24}.+/
const ABSOLUTE_PATH_RE = /(?:^|[\s(:："'`])(\/(?:Users|Volumes|var|etc|tmp|home|root)\/[^\s"'`)]+)/
const SECRET_PATTERN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/i

export function countCodePoints(str) {
  if (typeof str !== 'string') return 0
  return Array.from(str).length
}

export function assertValidId(value, label = 'id') {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: must match ${ID_RE}`)
  }
}

export function assertSafeMessage(message, label = 'error.message') {
  if (typeof message !== 'string') {
    throw new Error(`${label} must be a string`)
  }
  const len = countCodePoints(message)
  if (len < 1 || len > 1200) {
    throw new Error(`${label} must be 1..1200 Unicode code points (got ${len})`)
  }
  if (ABSOLUTE_PATH_RE.test(message)) {
    throw new Error(`${label} must not leak local absolute paths`)
  }
  if (SECRET_PATTERN_RE.test(message)) {
    throw new Error(`${label} must not leak secrets or tokens`)
  }
}

export function validateWorkingText(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('working.text must be a non-empty string')
  }
  const trimmed = text.trim()
  if (BARE_WAIT_WORDS.has(trimmed.toLowerCase()) || BARE_WAIT_WORDS.has(trimmed)) {
    throw new Error(
      'working.text must not be a bare status like "waiting"/"pending"/"blocked"; use "等<角色/对象><动作>"'
    )
  }
  if (
    (trimmed.includes('等') || /\b(?:wait|waiting|block|blocked|pend|pending)\b/i.test(trimmed)) &&
    !WAIT_TEMPLATE_RE.test(trimmed)
  ) {
    throw new Error(
      'working.text describing a wait/block must follow "等<角色/对象><动作>" (e.g. "等主人确认是否上线")'
    )
  }
  assertSafeMessage(trimmed, 'working.text')
  return trimmed
}

export function extractWaitingTarget(workingText) {
  if (typeof workingText !== 'string') return null
  const trimmed = workingText.trim()
  if (!trimmed.startsWith('等')) return null
  const match = trimmed.match(/^等([^\s，,。：:（(确认裁定审复核放行回复签收同意拍板]{1,16})/)
  return match ? match[1] : trimmed.slice(1, 9)
}

const DEFAULT_FS_OPS = Object.freeze({
  mkdirSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  linkSync,
  unlinkSync,
})

function resolveFsOps(fsOps) {
  if (!fsOps) return DEFAULT_FS_OPS
  return { ...DEFAULT_FS_OPS, ...fsOps }
}

function unlinkBestEffort(path, ops) {
  try {
    ops.unlinkSync(path)
  } catch {
    // Ignore cleanup errors (e.g. ENOENT).
  }
}

export function writeTempFile0600(dir, prefix, payloadStr, fsOps) {
  const ops = resolveFsOps(fsOps)
  ops.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const rand = randomBytes(6).toString('hex')
  const tmpPath = join(dir, `.${prefix}.${process.pid}.${rand}.tmp`)
  const fd = ops.openSync(tmpPath, 'wx', 0o600)
  let closeAttempted = false
  try {
    ops.writeFileSync(fd, payloadStr, 'utf8')
    ops.fsyncSync(fd)
    closeAttempted = true
    ops.closeSync(fd)
    return tmpPath
  } catch (err) {
    if (!closeAttempted) {
      try {
        ops.closeSync(fd)
      } catch {
        // Preserve original write/fsync error.
      }
    }
    unlinkBestEffort(tmpPath, ops)
    throw err
  }
}

function fsyncDirBestEffort(dir, ops = DEFAULT_FS_OPS) {
  try {
    const dfd = ops.openSync(dir, 'r')
    try {
      ops.fsyncSync(dfd)
    } finally {
      ops.closeSync(dfd)
    }
  } catch {
    // Some platforms/filesystems do not permit fsync on directory fds.
  }
}

/**
 * Atomic JSON replacement for versioned snapshot files (status.json, state.json):
 * writes exclusively to a 0600 sibling temp file, fsyncs it, then atomically renames
 * over targetPath. Never mutates targetPath in place.
 */
export function atomicReplaceJson(targetPath, obj, fsOps) {
  const ops = resolveFsOps(fsOps)
  const dir = dirname(targetPath)
  const base = basename(targetPath)
  const payload = JSON.stringify(obj, null, 2) + '\n'
  const tmpPath = writeTempFile0600(dir, base, payload, ops)
  try {
    ops.renameSync(tmpPath, targetPath)
    fsyncDirBestEffort(dir, ops)
  } catch (err) {
    unlinkBestEffort(tmpPath, ops)
    throw err
  }
}

function canonicalizeJsonValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  const sorted = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalizeJsonValue(value[key])
    }
  }
  return sorted
}

export function hashCanonicalJson(value) {
  const canonical = JSON.stringify(canonicalizeJsonValue(value))
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Non-overwriting atomic JSON publish exclusively for immutable request records
 * and terminal receipts (claims/*, requests/<id>.json, results/<id>.json).
 * Reuses Item 1's writeTempFile0600 (0600 sibling tmp + fsync + failure cleanup),
 * then publishes via linkSync so an existing target fails atomically with EEXIST
 * and is NEVER overwritten. renameSync is strictly forbidden for these files.
 */
export function atomicPublishExclusiveJson(targetPath, obj, fsOps) {
  const ops = resolveFsOps(fsOps)
  const dir = dirname(targetPath)
  const base = basename(targetPath)
  const payload = JSON.stringify(obj, null, 2) + '\n'
  const tmpPath = writeTempFile0600(dir, base, payload, ops)
  try {
    ops.linkSync(tmpPath, targetPath)
    fsyncDirBestEffort(dir, ops)
    return { created: true, path: targetPath }
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { created: false, path: targetPath, code: 'EEXIST' }
    }
    throw err
  } finally {
    unlinkBestEffort(tmpPath, ops)
  }
}

export function normalizeRequestDoc(rawRequest, { defaultSession = 'default', defaultWorkspace = 'default' } = {}) {
  if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
    throw new Error('Request must be an object')
  }
  const req = {
    protocol: rawRequest.protocol ?? MEP_CORE_PROTOCOL,
    session: rawRequest.session ?? defaultSession,
    workspace: rawRequest.workspace ?? defaultWorkspace,
    id: rawRequest.id,
    action: rawRequest.action,
    effect: rawRequest.effect ?? 'write',
    ...(rawRequest.baseRevision !== undefined ? { baseRevision: rawRequest.baseRevision } : {}),
    ...(rawRequest.input !== undefined ? { input: rawRequest.input } : {}),
  }
  if (req.protocol !== MEP_CORE_PROTOCOL) {
    throw new Error(`Unsupported protocol: ${req.protocol}`)
  }
  assertValidId(req.session, 'request.session')
  assertValidId(req.workspace, 'request.workspace')
  assertValidId(req.id, 'request.id')
  if (typeof req.action !== 'string' || req.action.trim().length === 0) {
    throw new Error('request.action must be a non-empty string')
  }
  return req
}

function pathExistsOnDisk(filePath) {
  try {
    lstatSync(filePath)
    return true
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
    return true
  }
}

/**
 * Zero-residue verification gate required before emitting a "failed" receipt (CORE.md:27).
 * Bare { clean: true } WITHOUT verifiable scope evidence (pathsToCheck / dirsToCheck / expectedSnapshots)
 * is strictly REJECTED (reason: "verifiable_scope_missing") so unverified side effects MUST downgrade
 * to "indeterminate" with next: "reconcile".
 */
export function verifyZeroResidue(residueCheck) {
  if (!residueCheck || typeof residueCheck !== 'object' || Array.isArray(residueCheck)) {
    return {
      verifiedClean: false,
      reason: 'residue_check_missing',
      verifiedChecks: 0,
      residualPaths: [],
      residualTmpFiles: [],
    }
  }
  if (residueCheck.unknownSideEffects === true) {
    return {
      verifiedClean: false,
      reason: 'unknown_side_effects',
      verifiedChecks: 0,
      residualPaths: Array.isArray(residueCheck.residualPaths) ? [...residueCheck.residualPaths] : [],
      residualTmpFiles: [],
    }
  }
  const reportedResidual = Array.isArray(residueCheck.residualPaths)
    ? residueCheck.residualPaths.filter((p) => typeof p === 'string' && p.length > 0)
    : []
  if (reportedResidual.length > 0) {
    return {
      verifiedClean: false,
      reason: 'residual_paths_reported',
      verifiedChecks: 0,
      residualPaths: reportedResidual,
      residualTmpFiles: [],
    }
  }

  let verifiedChecks = 0

  // 1) Verifiable path checks: engine actively lstats every listed path and requires ENOENT.
  if (residueCheck.pathsToCheck !== undefined) {
    if (!Array.isArray(residueCheck.pathsToCheck)) {
      return {
        verifiedClean: false,
        reason: 'invalid_paths_to_check',
        verifiedChecks: 0,
        residualPaths: [],
        residualTmpFiles: [],
      }
    }
    const existingPaths = []
    for (const p of residueCheck.pathsToCheck) {
      if (typeof p !== 'string' || p.trim().length === 0) {
        return {
          verifiedClean: false,
          reason: 'invalid_paths_to_check',
          verifiedChecks: 0,
          residualPaths: [],
          residualTmpFiles: [],
        }
      }
      verifiedChecks += 1
      if (pathExistsOnDisk(p)) {
        existingPaths.push(p)
      }
    }
    if (existingPaths.length > 0) {
      return {
        verifiedClean: false,
        reason: 'residual_path_exists_on_disk',
        verifiedChecks,
        residualPaths: existingPaths,
        residualTmpFiles: [],
      }
    }
  }

  // 2) Verifiable directory checks: every listed directory must have 0 .tmp files and
  //    no unexpected entries outside allowedNames (defaults to empty dir).
  if (residueCheck.dirsToCheck !== undefined) {
    if (!Array.isArray(residueCheck.dirsToCheck)) {
      return {
        verifiedClean: false,
        reason: 'invalid_dirs_to_check',
        verifiedChecks: 0,
        residualPaths: [],
        residualTmpFiles: [],
      }
    }
    const foundTmps = []
    const unexpectedEntries = []
    for (const item of residueCheck.dirsToCheck) {
      const dir = typeof item === 'string' ? item : item?.dir
      const allowedNames = new Set(Array.isArray(item?.allowedNames) ? item.allowedNames : [])
      if (typeof dir !== 'string' || dir.trim().length === 0) {
        return {
          verifiedClean: false,
          reason: 'invalid_dirs_to_check',
          verifiedChecks: 0,
          residualPaths: [],
          residualTmpFiles: [],
        }
      }
      verifiedChecks += 1
      try {
        for (const name of readdirSync(dir)) {
          if (name.endsWith('.tmp')) {
            foundTmps.push(join(dir, name))
          } else if (!allowedNames.has(name)) {
            unexpectedEntries.push(join(dir, name))
          }
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          return {
            verifiedClean: false,
            reason: 'residue_dir_check_error',
            verifiedChecks,
            residualPaths: [],
            residualTmpFiles: [],
          }
        }
      }
    }
    if (foundTmps.length > 0) {
      return {
        verifiedClean: false,
        reason: 'residual_tmp_exists_on_disk',
        verifiedChecks,
        residualPaths: [],
        residualTmpFiles: foundTmps,
      }
    }
    if (unexpectedEntries.length > 0) {
      return {
        verifiedClean: false,
        reason: 'residual_entries_exist_on_disk',
        verifiedChecks,
        residualPaths: unexpectedEntries,
        residualTmpFiles: [],
      }
    }
  }

  // 3) Verifiable snapshot checks: every listed target must match its expected pre-execution sha256 or absence.
  if (residueCheck.expectedSnapshots !== undefined) {
    if (!Array.isArray(residueCheck.expectedSnapshots)) {
      return {
        verifiedClean: false,
        reason: 'invalid_expected_snapshots',
        verifiedChecks: 0,
        residualPaths: [],
        residualTmpFiles: [],
      }
    }
    const mismatched = []
    for (const snap of residueCheck.expectedSnapshots) {
      if (!snap || typeof snap !== 'object' || typeof snap.path !== 'string' || snap.path.trim().length === 0) {
        return {
          verifiedClean: false,
          reason: 'invalid_expected_snapshots',
          verifiedChecks: 0,
          residualPaths: [],
          residualTmpFiles: [],
        }
      }
      verifiedChecks += 1
      if (snap.exists === false) {
        if (pathExistsOnDisk(snap.path)) mismatched.push(snap.path)
      } else if (typeof snap.sha256 === 'string' && snap.sha256.length === 64) {
        if (!pathExistsOnDisk(snap.path)) {
          mismatched.push(snap.path)
        } else {
          const actualSha = createHash('sha256').update(readFileSync(snap.path)).digest('hex')
          if (actualSha !== snap.sha256) mismatched.push(snap.path)
        }
      } else {
        return {
          verifiedClean: false,
          reason: 'invalid_expected_snapshots',
          verifiedChecks,
          residualPaths: [],
          residualTmpFiles: [],
        }
      }
    }
    if (mismatched.length > 0) {
      return {
        verifiedClean: false,
        reason: 'snapshot_mismatch_on_disk',
        verifiedChecks,
        residualPaths: mismatched,
        residualTmpFiles: [],
      }
    }
  }

  // Mandatory verifiable scope: bare { clean: true } without at least one concrete engine-verified check is forbidden.
  if (verifiedChecks < 1) {
    return {
      verifiedClean: false,
      reason: 'verifiable_scope_missing',
      verifiedChecks: 0,
      residualPaths: [],
      residualTmpFiles: [],
    }
  }

  if (residueCheck.clean !== true) {
    return {
      verifiedClean: false,
      reason: 'residue_not_confirmed_clean',
      verifiedChecks,
      residualPaths: [],
      residualTmpFiles: [],
    }
  }

  return {
    verifiedClean: true,
    reason: 'verified_zero_residue',
    verifiedChecks,
    residualPaths: [],
    residualTmpFiles: [],
  }
}

/**
 * Validates MEP Core four-state receipts (succeeded / rejected / failed / indeterminate):
 * - indeterminate MUST set error.next === "reconcile" (and next === "reconcile", autoRetryAllowed === false).
 * - failed MUST carry residueVerifiedClean === true AND verifiedResidueChecks >= 1 (engine-verified zero residue).
 * - rejected MUST set error.next in LOCAL_REJECTED_NEXT.
 */
export function validateReceiptDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('receipt must be an object')
  }
  if (doc.protocol !== MEP_CORE_PROTOCOL) {
    throw new Error(`receipt.protocol must be "${MEP_CORE_PROTOCOL}"`)
  }
  assertValidId(doc.session, 'receipt.session')
  assertValidId(doc.workspace, 'receipt.workspace')
  assertValidId(doc.id, 'receipt.id')
  if (!RECEIPT_STATUSES.has(doc.status)) {
    throw new Error(`receipt.status must be one of ${[...RECEIPT_STATUSES].join('/')}`)
  }

  if (doc.status === 'succeeded') {
    if ('error' in doc && doc.error !== undefined) {
      throw new Error('succeeded receipt must not include error')
    }
    return doc
  }

  if ('output' in doc && doc.output !== undefined) {
    throw new Error(`${doc.status} receipt must not include output`)
  }
  if (!doc.error || typeof doc.error !== 'object' || Array.isArray(doc.error)) {
    throw new Error(`${doc.status} receipt requires error object`)
  }
  if (typeof doc.error.code !== 'string' || !ERROR_CODE_RE.test(doc.error.code)) {
    throw new Error('receipt.error.code must match ^[a-z][a-z0-9_]*$')
  }
  if (!UPSTREAM_ERROR_NEXT.has(doc.error.next)) {
    throw new Error(`receipt.error.next invalid: ${doc.error.next}`)
  }
  assertSafeMessage(doc.error.message, 'receipt.error.message')

  if (doc.status === 'rejected' && !LOCAL_REJECTED_NEXT.has(doc.error.next)) {
    throw new Error(`rejected receipt error.next must be one of ${[...LOCAL_REJECTED_NEXT].join('/')}`)
  }

  if (doc.status === 'failed') {
    if (doc.residueVerifiedClean !== true) {
      throw new Error('failed receipt requires residueVerifiedClean === true; otherwise classify as indeterminate')
    }
    if (!Number.isInteger(doc.verifiedResidueChecks) || doc.verifiedResidueChecks < 1) {
      throw new Error('failed receipt requires verifiedResidueChecks >= 1; otherwise classify as indeterminate')
    }
  }

  if (doc.status === 'indeterminate') {
    if (doc.error.next !== 'reconcile') {
      throw new Error('indeterminate receipt MUST set error.next === "reconcile"')
    }
    if ('next' in doc && doc.next !== 'reconcile') {
      throw new Error('indeterminate receipt MUST set next === "reconcile"')
    }
    if ('autoRetryAllowed' in doc && doc.autoRetryAllowed !== false) {
      throw new Error('indeterminate receipt MUST forbid auto-retry (autoRetryAllowed === false)')
    }
  }

  return doc
}

export function canAutoRetryReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') {
    return { allowed: false, next: 'reconcile', reason: 'missing_receipt_requires_reconcile' }
  }
  if (receipt.status === 'indeterminate') {
    return { allowed: false, next: 'reconcile', reason: 'indeterminate_requires_reconcile' }
  }
  if (receipt.status === 'succeeded') {
    return { allowed: false, next: 'none', reason: 'already_succeeded' }
  }
  if (receipt.status === 'rejected') {
    return { allowed: false, next: receipt.error?.next ?? 'fix', reason: 'rejected_requires_caller_action' }
  }
  if (receipt.status === 'failed') {
    if (receipt.residueVerifiedClean !== true || !Number.isInteger(receipt.verifiedResidueChecks) || receipt.verifiedResidueChecks < 1) {
      return { allowed: false, next: 'reconcile', reason: 'failed_without_zero_residue_verification' }
    }
    const next = receipt.error?.next ?? 'stop'
    return {
      allowed: next === 'retry',
      next,
      reason: next === 'retry' ? 'verified_clean_retryable_failure' : 'failure_next_not_retry',
    }
  }
  return { allowed: false, next: 'reconcile', reason: 'unknown_status_requires_reconcile' }
}

/**
 * Classifies an execution outcome into a validated four-state MEP receipt:
 * - "failed" is gated by verifyZeroResidue(); any residual, unverified/unknown state, or
 *   missing verifiable scope (e.g. bare { clean: true }) is automatically downgraded to
 *   "indeterminate" with next: "reconcile" and autoRetryAllowed: false.
 * - "indeterminate" strictly enforces next: "reconcile" and forbids auto-retry.
 */
export function classifyOutcomeReceipt(baseFields, execOut = {}) {
  const requestedStatus = execOut?.status ?? 'succeeded'
  if (!RECEIPT_STATUSES.has(requestedStatus)) {
    throw new Error(`Unsupported receipt status: ${requestedStatus}`)
  }

  const common = {
    protocol: MEP_CORE_PROTOCOL,
    session: baseFields.session,
    workspace: baseFields.workspace,
    id: baseFields.id,
    action: baseFields.action,
    requestHash: baseFields.requestHash,
    completedAt: baseFields.completedAt,
  }

  if (requestedStatus === 'succeeded') {
    return validateReceiptDoc({
      ...common,
      status: 'succeeded',
      autoRetryAllowed: false,
      ...(baseFields.revision !== undefined ? { revision: baseFields.revision } : {}),
      ...(execOut?.output !== undefined ? { output: execOut.output } : {}),
    })
  }

  if (requestedStatus === 'rejected') {
    const code = execOut?.error?.code ?? 'request_rejected'
    const next = execOut?.error?.next ?? 'fix'
    const message = execOut?.error?.message ?? 'Request was rejected before any side effect.'
    return validateReceiptDoc({
      ...common,
      status: 'rejected',
      next,
      autoRetryAllowed: false,
      error: { code, next, message },
    })
  }

  if (requestedStatus === 'indeterminate') {
    if (execOut?.next !== undefined && execOut.next !== 'reconcile') {
      throw new Error('indeterminate receipt MUST enforce next === "reconcile"')
    }
    if (execOut?.error?.next !== undefined && execOut.error.next !== 'reconcile') {
      throw new Error('indeterminate receipt MUST enforce error.next === "reconcile"')
    }
    if (execOut?.autoRetryAllowed === true) {
      throw new Error('indeterminate receipt MUST forbid auto-retry (autoRetryAllowed === false)')
    }
    const code = execOut?.error?.code ?? 'outcome_indeterminate'
    const message =
      execOut?.error?.message ??
      'Execution outcome is uncertain; reconcile original request, state, and artifacts before any rerun.'
    return validateReceiptDoc({
      ...common,
      status: 'indeterminate',
      next: 'reconcile',
      autoRetryAllowed: false,
      error: { code, next: 'reconcile', message },
    })
  }

  // requestedStatus === 'failed': MUST pass zero-residue gate with verifiable scope, otherwise downgrade to indeterminate.
  const residue = verifyZeroResidue(execOut?.residueCheck)
  const code = execOut?.error?.code ?? 'execution_failed'
  if (!residue.verifiedClean) {
    const baseMsg = execOut?.error?.message ?? 'Execution failed without verified zero-residue proof.'
    const safeMsg = `${baseMsg} Downgraded to indeterminate (${residue.reason}); reconcile before any rerun.`
    return validateReceiptDoc({
      ...common,
      status: 'indeterminate',
      next: 'reconcile',
      autoRetryAllowed: false,
      downgradedFromFailed: true,
      residueVerifiedClean: false,
      verifiedResidueChecks: residue.verifiedChecks,
      residueReason: residue.reason,
      error: { code, next: 'reconcile', message: safeMsg },
    })
  }

  const next = execOut?.error?.next ?? 'retry'
  const message = execOut?.error?.message ?? 'Execution failed cleanly with verified zero residue.'
  return validateReceiptDoc({
    ...common,
    status: 'failed',
    next,
    residueVerifiedClean: true,
    verifiedResidueChecks: residue.verifiedChecks,
    residueReason: residue.reason,
    autoRetryAllowed: next === 'retry',
    error: { code, next, message },
  })
}

export function readJsonIfExists(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8')
    return JSON.parse(raw)
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
}

export function validateStatusDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('status.json must be an object')
  }
  const allowedKeys = new Set([
    'mep',
    'alive',
    'state',
    'order',
    'working',
    'refused',
    'revision',
  ])
  for (const key of Object.keys(doc)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unexpected key in status.json: ${key}`)
    }
  }
  if (doc.mep !== MEP_STATUS_VERSION) {
    throw new Error(`status.mep must equal ${MEP_STATUS_VERSION}`)
  }
  if (!Number.isInteger(doc.alive) || doc.alive <= 0) {
    throw new Error('status.alive must be a positive integer Unix ms timestamp')
  }
  if (!STATUS_STATES.has(doc.state)) {
    throw new Error(`status.state must be one of ${[...STATUS_STATES].join('/')}`)
  }
  if (doc.order !== null) {
    assertValidId(doc.order, 'status.order')
  }
  if ('working' in doc) {
    if (!doc.working || typeof doc.working !== 'object' || Array.isArray(doc.working)) {
      throw new Error('status.working must be omitted when idle (never null)')
    }
    assertValidId(doc.working.id, 'status.working.id')
    validateWorkingText(doc.working.text)
    if (!Number.isInteger(doc.working.at) || doc.working.at <= 0) {
      throw new Error('status.working.at must be a positive integer Unix ms')
    }
  }
  if ('refused' in doc) {
    if (!doc.refused || typeof doc.refused !== 'object' || Array.isArray(doc.refused)) {
      throw new Error('status.refused must be omitted when absent (never null)')
    }
    assertValidId(doc.refused.id, 'status.refused.id')
    if (typeof doc.refused.code !== 'string' || !ERROR_CODE_RE.test(doc.refused.code)) {
      throw new Error('status.refused.code must match ^[a-z][a-z0-9_]*$')
    }
    assertSafeMessage(doc.refused.message, 'status.refused.message')
    if (!Number.isInteger(doc.refused.at) || doc.refused.at <= 0) {
      throw new Error('status.refused.at must be a positive integer Unix ms')
    }
  }
  if (!('revision' in doc)) {
    throw new Error('status.revision is required (non-empty string or null)')
  }
  if (doc.revision !== null) {
    if (typeof doc.revision !== 'string' || doc.revision.trim().length === 0) {
      throw new Error('status.revision must be a non-empty string or null')
    }
  }
  return doc
}

export function evaluateStatusHealth(statusDoc, nowMs = Date.now(), staleMs = DEFAULT_STALE_MS) {
  validateStatusDoc(statusDoc)
  const ageMs = nowMs - statusDoc.alive
  const isStale = ageMs >= staleMs
  const effectiveState = isStale ? 'stale' : statusDoc.state
  const waitingTarget = statusDoc.working ? extractWaitingTarget(statusDoc.working.text) : null
  return {
    nowMs,
    alive: statusDoc.alive,
    ageMs,
    staleMs,
    rawState: statusDoc.state,
    effectiveState,
    isStale,
    order: statusDoc.order,
    revision: statusDoc.revision ?? null,
    working: statusDoc.working ?? null,
    waitingTarget,
    refused: statusDoc.refused ?? null,
  }
}

function assertSafeMepRoot(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    throw new Error('rootDir must be a non-empty path')
  }
  const resolved = resolve(rootDir)
  if (
    resolved.includes(`${sep}AOCI`) ||
    resolved.includes(`${sep}plugins`) ||
    resolved.includes(`${sep}skills`)
  ) {
    throw new Error(`Refusing to place MEP store inside protected directory: ${resolved}`)
  }
  return resolved
}

export class MepStatusStore {
  constructor({ rootDir, botId, session = 'default', workspace = 'default', fsOps }) {
    this.rootDir = assertSafeMepRoot(rootDir)
    assertValidId(botId, 'botId')
    assertValidId(session, 'session')
    assertValidId(workspace, 'workspace')
    this.botId = botId
    this.session = session
    this.workspace = workspace
    this.fsOps = fsOps
    this.botDir = join(this.rootDir, 'mep', 'bots', botId)
    this.statusPath = join(this.botDir, 'status.json')
    this.statePath = join(this.botDir, 'state.json')
    this.sessionsDir = join(this.botDir, 'sessions')
    this.claimsDir = this.claimsDirFor(this.session)
    this.requestsDir = this.requestsDirFor(this.session)
    this.resultsDir = this.resultsDirFor(this.session)
  }

  sessionDir(session = this.session) {
    assertValidId(session, 'session')
    return join(this.sessionsDir, session)
  }

  claimsDirFor(session = this.session) {
    return join(this.sessionDir(session), 'claims')
  }

  requestsDirFor(session = this.session) {
    return join(this.sessionDir(session), 'requests')
  }

  resultsDirFor(session = this.session) {
    return join(this.sessionDir(session), 'results')
  }

  claimPath(id, session = this.session) {
    assertValidId(id, 'id')
    return join(this.claimsDirFor(session), `${id}.claim.json`)
  }

  requestPath(id, session = this.session) {
    assertValidId(id, 'id')
    return join(this.requestsDirFor(session), `${id}.json`)
  }

  resultPath(id, session = this.session) {
    assertValidId(id, 'id')
    return join(this.resultsDirFor(session), `${id}.json`)
  }

  init({ order = null, initialData = {}, nowMs = Date.now() } = {}) {
    const ops = resolveFsOps(this.fsOps)
    for (const dir of [this.botDir, this.sessionsDir, this.claimsDir, this.requestsDir, this.resultsDir]) {
      ops.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    const existingState = readJsonIfExists(this.statePath)
    if (!existingState) {
      atomicReplaceJson(
        this.statePath,
        {
          protocol: MEP_CORE_PROTOCOL,
          session: this.session,
          workspace: this.workspace,
          revision: 'rev-0',
          seq: 0,
          updatedAt: nowMs,
          data: initialData,
        },
        this.fsOps
      )
    }
    const state = this.readState()
    const existingStatus = readJsonIfExists(this.statusPath)
    if (!existingStatus) {
      const doc = validateStatusDoc({
        mep: MEP_STATUS_VERSION,
        alive: nowMs,
        state: 'open',
        order,
        revision: state.revision,
      })
      atomicReplaceJson(this.statusPath, doc, this.fsOps)
    }
    return {
      botDir: this.botDir,
      statusPath: this.statusPath,
      statePath: this.statePath,
      status: this.readStatus(),
      state,
    }
  }

  readState() {
    const doc = readJsonIfExists(this.statePath)
    if (!doc) throw new Error('state.json not initialized')
    return doc
  }

  readStatus() {
    const doc = readJsonIfExists(this.statusPath)
    if (!doc) throw new Error('status.json not initialized')
    return validateStatusDoc(doc)
  }

  /**
   * Atomically updates status.json (with revision preserved or explicitly advanced)
   * via temp file + fsync + rename.
   */
  writeStatus(patch = {}) {
    const prev = readJsonIfExists(this.statusPath) || {
      mep: MEP_STATUS_VERSION,
      alive: Date.now(),
      state: 'open',
      order: null,
      revision: readJsonIfExists(this.statePath)?.revision ?? 'rev-0',
    }
    const next = {
      mep: MEP_STATUS_VERSION,
      alive: patch.alive ?? Date.now(),
      state: patch.state ?? prev.state,
      order: 'order' in patch ? patch.order : prev.order,
      revision: 'revision' in patch ? patch.revision : (prev.revision ?? null),
    }

    if ('working' in patch) {
      if (patch.working !== undefined && patch.working !== null) {
        next.working = {
          id: patch.working.id,
          text: validateWorkingText(patch.working.text),
          at: patch.working.at ?? Date.now(),
        }
      }
    } else if ('working' in prev && prev.working) {
      next.working = prev.working
    }

    if ('refused' in patch) {
      if (patch.refused !== undefined && patch.refused !== null) {
        next.refused = {
          id: patch.refused.id,
          code: patch.refused.code,
          message: patch.refused.message,
          at: patch.refused.at ?? Date.now(),
        }
      }
    } else if ('refused' in prev && prev.refused) {
      next.refused = prev.refused
    }

    validateStatusDoc(next)
    atomicReplaceJson(this.statusPath, next, this.fsOps)
    return next
  }

  /**
   * Advances state.json sequence/revision and mirrors the new revision atomically
   * into status.json. Enforces expectedBaseRevision when supplied (optimistic CAS).
   */
  advanceRevision({ expectedBaseRevision, nextData, statusPatch = {}, nowMs = Date.now() } = {}) {
    const current = this.readState()
    if (expectedBaseRevision !== undefined && current.revision !== expectedBaseRevision) {
      const err = new Error(
        `revision_mismatch: expected ${expectedBaseRevision}, actual ${current.revision}`
      )
      err.code = 'revision_mismatch'
      err.actualRevision = current.revision
      throw err
    }
    const nextSeq = (current.seq ?? 0) + 1
    const nextRevision = `rev-${nextSeq}`
    const nextState = {
      ...current,
      revision: nextRevision,
      seq: nextSeq,
      updatedAt: nowMs,
      data: nextData !== undefined ? nextData : current.data,
    }
    atomicReplaceJson(this.statePath, nextState, this.fsOps)
    const nextStatus = this.writeStatus({
      ...statusPatch,
      alive: statusPatch.alive ?? nowMs,
      revision: nextRevision,
    })
    return { revision: nextRevision, seq: nextSeq, state: nextState, status: nextStatus }
  }

  setOffline(nowMs = Date.now()) {
    return this.writeStatus({ state: 'offline', order: null, working: undefined, alive: nowMs })
  }

  setStopped(nowMs = Date.now()) {
    return this.writeStatus({ state: 'stopped', order: null, working: undefined, alive: nowMs })
  }

  evaluateHealth(nowMs = Date.now(), staleMs = DEFAULT_STALE_MS) {
    return evaluateStatusHealth(this.readStatus(), nowMs, staleMs)
  }

  readClaim(id, session = this.session) {
    return readJsonIfExists(this.claimPath(id, session))
  }

  readRequest(id, session = this.session) {
    return readJsonIfExists(this.requestPath(id, session))
  }

  readReceipt(id, session = this.session) {
    return readJsonIfExists(this.resultPath(id, session))
  }

  /**
   * Pure read-only idempotency pre-check ("先算后写"):
   * Computes canonical request hash and inspects existing claim/request/result
   * within strict (session, id) scope BEFORE any write or side effect occurs.
   */
  inspectIdempotencyDecision(rawRequest) {
    const req = normalizeRequestDoc(rawRequest, {
      defaultSession: this.session,
      defaultWorkspace: this.workspace,
    })
    const requestHash = hashCanonicalJson(req)
    const cPath = this.claimPath(req.id, req.session)
    const reqPath = this.requestPath(req.id, req.session)
    const resPath = this.resultPath(req.id, req.session)

    const existingClaim = readJsonIfExists(cPath)
    const existingRequest = readJsonIfExists(reqPath)
    const existingReceipt = readJsonIfExists(resPath)

    if (!existingClaim && !existingRequest && !existingReceipt) {
      return {
        action: 'proceed_fresh',
        req,
        requestHash,
        claimPath: cPath,
        requestPath: reqPath,
        resultPath: resPath,
        existingClaim: null,
        existingRequest: null,
        existingReceipt: null,
      }
    }

    const storedHash =
      existingClaim?.requestHash ??
      existingRequest?.requestHash ??
      (existingRequest
        ? hashCanonicalJson(
            normalizeRequestDoc(existingRequest, {
              defaultSession: this.session,
              defaultWorkspace: this.workspace,
            })
          )
        : null) ??
      existingReceipt?.requestHash ??
      null

    if (storedHash !== null && storedHash !== requestHash) {
      return {
        action: 'reject_conflict',
        reason: 'id_conflict',
        req,
        requestHash,
        claimPath: cPath,
        requestPath: reqPath,
        resultPath: resPath,
        existingClaim,
        existingRequest,
        existingReceipt,
      }
    }

    if (existingReceipt) {
      return {
        action: 'return_completed',
        req,
        requestHash,
        claimPath: cPath,
        requestPath: reqPath,
        resultPath: resPath,
        existingClaim,
        existingRequest,
        existingReceipt,
      }
    }

    return {
      action: 'return_in_flight',
      req,
      requestHash,
      claimPath: cPath,
      requestPath: reqPath,
      resultPath: resPath,
      existingClaim,
      existingRequest,
      existingReceipt: null,
    }
  }

  _materializeDecision(decision) {
    const { action, req, requestPath: reqPath, resultPath: resPath, existingRequest, existingReceipt } = decision
    if (action === 'return_completed') {
      const retryPolicy = canAutoRetryReceipt(existingReceipt)
      const isIndeterminate = existingReceipt?.status === 'indeterminate'
      return {
        branch: 'completed',
        status: 'completed',
        deduplicated: true,
        conflict: false,
        inFlight: false,
        completed: true,
        executed: false,
        replayed: true,
        needsReconciliation: isIndeterminate,
        autoRetryAllowed: retryPolicy.allowed,
        next: isIndeterminate ? 'reconcile' : (existingReceipt?.next ?? existingReceipt?.error?.next ?? null),
        receipt: existingReceipt,
        request: existingRequest ?? null,
        persistedRequestPath: existingRequest ? reqPath : null,
        persistedReceiptPath: resPath,
      }
    }
    if (action === 'return_in_flight') {
      return {
        branch: 'in_flight',
        status: 'in_progress',
        deduplicated: true,
        conflict: false,
        inFlight: true,
        completed: false,
        executed: false,
        replayed: true,
        needsReconciliation: true,
        receipt: null,
        request: existingRequest ?? decision.existingClaim ?? null,
        persistedRequestPath: existingRequest ? reqPath : null,
        persistedReceiptPath: null,
      }
    }
    return {
      branch: 'conflict',
      status: 'rejected',
      deduplicated: false,
      conflict: true,
      inFlight: Boolean(!existingReceipt),
      completed: Boolean(existingReceipt),
      executed: false,
      replayed: false,
      needsReconciliation: false,
      error: {
        code: 'id_conflict',
        message: `Request id "${req.id}" was already bound to different content; original request and receipt were preserved.`,
      },
      receipt: null,
      originalReceipt: existingReceipt ?? null,
      persistedRequestPath: existingRequest ? reqPath : null,
      persistedReceiptPath: existingReceipt ? resPath : null,
    }
  }

  /**
   * Idempotent request submission with non-overwriting publish:
   * 1. Pre-computes idempotency decision BEFORE any write or executor call ("先算后写").
   * 2. Refuses auto-retry with a new id when retryOf/replacesRequestId is pending reconciliation.
   * 3. Durably publishes claims/<session>__<id>.claim.json and requests/<id>.json via
   *    atomicPublishExclusiveJson (writeTempFile0600 + linkSync, NEVER renameSync).
   * 4. Invokes executor ONLY after exclusive claim & request publish succeed.
   * 5. Publishes terminal receipt results/<id>.json via atomicPublishExclusiveJson (NEVER overwrites).
   * 6. Updates status.json / state.json ONLY via Item 1's atomicReplaceJson (renameSync).
   */
  async submitRequest(rawRequest, executor, opts = {}) {
    // Step 1: Pure read-only pre-check ("先算后写") — ZERO writes, ZERO side effects.
    const preDecision = this.inspectIdempotencyDecision(rawRequest)
    const { req, requestHash, claimPath: cPath, requestPath: reqPath, resultPath: resPath } = preDecision

    // Step 1b: Forbid retrying an unresolved (pending reconciliation) OR indeterminate request with a new request id within the same session.
    const retryTargetId = rawRequest.retryOf ?? rawRequest.replacesRequestId ?? null
    if (retryTargetId !== null) {
      assertValidId(retryTargetId, 'request.retryOf')
      if (retryTargetId !== req.id) {
        const priorClaim = readJsonIfExists(this.claimPath(retryTargetId, req.session))
        const priorReq = readJsonIfExists(this.requestPath(retryTargetId, req.session))
        const priorReceipt = readJsonIfExists(this.resultPath(retryTargetId, req.session))
        if ((priorClaim || priorReq) && !priorReceipt) {
          return {
            branch: 'conflict',
            status: 'rejected',
            deduplicated: false,
            conflict: true,
            inFlight: false,
            completed: false,
            executed: false,
            replayed: false,
            needsReconciliation: true,
            autoRetryAllowed: false,
            next: 'reconcile',
            error: {
              code: 'reconciliation_required_no_new_id_retry',
              next: 'reconcile',
              message: `Request "${retryTargetId}" is pending reconciliation; retrying with a new id "${req.id}" is forbidden.`,
              originalId: retryTargetId,
            },
            receipt: null,
            originalReceipt: null,
            persistedRequestPath: priorReq ? this.requestPath(retryTargetId, req.session) : null,
            persistedReceiptPath: null,
          }
        }
        if (priorReceipt && priorReceipt.status === 'indeterminate') {
          return {
            branch: 'conflict',
            status: 'rejected',
            deduplicated: false,
            conflict: true,
            inFlight: false,
            completed: true,
            executed: false,
            replayed: false,
            needsReconciliation: true,
            autoRetryAllowed: false,
            next: 'reconcile',
            error: {
              code: 'indeterminate_reconcile_required_no_auto_retry',
              next: 'reconcile',
              message: `Request "${retryTargetId}" ended in indeterminate; must reconcile before any rerun and auto-retry with a new id "${req.id}" is forbidden.`,
              originalId: retryTargetId,
            },
            receipt: null,
            originalReceipt: priorReceipt,
            persistedRequestPath: priorReq ? this.requestPath(retryTargetId, req.session) : null,
            persistedReceiptPath: this.resultPath(retryTargetId, req.session),
          }
        }
      }
    }

    if (preDecision.action !== 'proceed_fresh') {
      return this._materializeDecision(preDecision)
    }

    if (typeof executor !== 'function') {
      throw new Error('executor must be a function')
    }

    // Step 2: Durable non-overwriting claim & request publish via linkSync (STILL BEFORE executor).
    const nowMs = opts.nowMs ?? Date.now()
    const claimRecord = {
      protocol: MEP_CORE_PROTOCOL,
      session: req.session,
      workspace: req.workspace,
      id: req.id,
      requestHash,
      claimedAt: nowMs,
      pid: process.pid,
    }
    const claimPub = atomicPublishExclusiveJson(cPath, claimRecord, this.fsOps)
    if (!claimPub.created) {
      // Lost concurrent race on claim: re-read and return without ever running executor.
      const raceDecision = this.inspectIdempotencyDecision(rawRequest)
      return this._materializeDecision(raceDecision)
    }

    const reqRecord = {
      ...req,
      requestHash,
      claimedAt: nowMs,
    }
    const reqPub = atomicPublishExclusiveJson(reqPath, reqRecord, this.fsOps)
    if (!reqPub.created) {
      // Request file already existed under (req.session, req.id): remove our stray claim,
      // preserve original request/receipt untouched, and re-evaluate without calling executor.
      unlinkBestEffort(cPath, resolveFsOps(this.fsOps))
      const raceDecision = this.inspectIdempotencyDecision(rawRequest)
      return this._materializeDecision(raceDecision)
    }

    // Step 3: Optionally record in-flight working state in status.json (via Item 1 atomicReplaceJson),
    // then run executor strictly ONCE after durable claim & request are on disk.
    const updateStatus = opts.updateStatus !== false && readJsonIfExists(this.statusPath) !== null
    if (updateStatus) {
      const workingText = opts.workingText ?? `执行请求 ${req.action}`
      this.writeStatus({
        alive: nowMs,
        order: req.id,
        working: { id: req.id, text: workingText, at: nowMs },
      })
    }

    let execOut
    try {
      execOut = await executor(reqRecord)
    } catch (err) {
      if (opts.publishIndeterminateOnThrow === true) {
        execOut = {
          status: 'indeterminate',
          error: {
            code: typeof err?.code === 'string' && ERROR_CODE_RE.test(err.code) ? err.code : 'executor_uncertain_error',
            next: 'reconcile',
            message: 'Executor threw after request claim; side-effect state is unknown and must be reconciled.',
          },
        }
      } else {
        throw err
      }
    }
    const finishedAt = opts.finishedAt ?? Date.now()
    const targetStatus = execOut?.status ?? 'succeeded'

    let nextRevision = undefined
    if (targetStatus === 'succeeded' && execOut && execOut.advanceRevision) {
      const adv = this.advanceRevision({
        expectedBaseRevision: req.baseRevision,
        nextData: execOut.nextData,
        statusPatch: { alive: finishedAt, working: undefined },
        nowMs: finishedAt,
      })
      nextRevision = adv.revision
    }

    const receiptDoc = classifyOutcomeReceipt(
      {
        session: req.session,
        workspace: req.workspace,
        id: req.id,
        action: req.action,
        requestHash,
        completedAt: finishedAt,
        revision: nextRevision,
      },
      execOut
    )

    // Step 4: Non-overwriting terminal receipt publish via linkSync (NEVER renameSync).
    const resPub = atomicPublishExclusiveJson(resPath, receiptDoc, this.fsOps)
    if (!resPub.created) {
      throw new Error(`Refused to overwrite existing terminal receipt sessions/${req.session}/results/${req.id}.json`)
    }

    if (updateStatus && !(targetStatus === 'succeeded' && execOut && execOut.advanceRevision)) {
      this.writeStatus({
        alive: finishedAt,
        working: undefined,
      })
    }

    const retryPolicy = canAutoRetryReceipt(receiptDoc)
    return {
      branch: 'completed',
      status: 'completed',
      deduplicated: false,
      conflict: false,
      inFlight: false,
      completed: true,
      executed: true,
      replayed: false,
      needsReconciliation: receiptDoc.status === 'indeterminate',
      autoRetryAllowed: retryPolicy.allowed,
      next: receiptDoc.status === 'indeterminate' ? 'reconcile' : (receiptDoc.next ?? receiptDoc.error?.next ?? null),
      receipt: receiptDoc,
      request: reqRecord,
      persistedRequestPath: reqPath,
      persistedReceiptPath: resPath,
    }
  }

  /**
   * Crash-recovery scan: inspects durable claims and requests lacking terminal
   * sessions/<session>/results/<id>.json within strict (session, id) scope.
   * NEVER classifies an unresolved durable claim/request as "unexecuted" ("未执行"):
   * every entry is classified as "pending_reconciliation" ("待对账") with auto-retry under a new id forbidden.
   */
  scanPendingReconciliation({ session } = {}) {
    const safeReadDir = (dir) => {
      try {
        return readdirSync(dir).sort()
      } catch (err) {
        if (err && err.code === 'ENOENT') return []
        throw err
      }
    }

    let sessionsToScan = []
    if (session !== undefined) {
      assertValidId(session, 'session')
      sessionsToScan = [session]
    } else {
      sessionsToScan = safeReadDir(this.sessionsDir).filter((name) => ID_RE.test(name))
    }

    const entriesByKey = new Map()

    for (const sess of sessionsToScan) {
      const cDir = this.claimsDirFor(sess)
      for (const file of safeReadDir(cDir)) {
        if (!file.endsWith('.claim.json')) continue
        const doc = readJsonIfExists(join(cDir, file))
        if (!doc || typeof doc.id !== 'string') continue
        const entrySession = typeof doc.session === 'string' && ID_RE.test(doc.session) ? doc.session : sess
        if (session !== undefined && entrySession !== session) continue
        const key = `${entrySession}\0${doc.id}`
        const entry = entriesByKey.get(key) ?? { id: doc.id, session: entrySession, claimDoc: null, reqDoc: null }
        entry.claimDoc = doc
        entriesByKey.set(key, entry)
      }

      const rDir = this.requestsDirFor(sess)
      for (const file of safeReadDir(rDir)) {
        if (!file.endsWith('.json') || file.startsWith('.')) continue
        const doc = readJsonIfExists(join(rDir, file))
        if (!doc || typeof doc.id !== 'string') continue
        const entrySession = typeof doc.session === 'string' && ID_RE.test(doc.session) ? doc.session : sess
        if (session !== undefined && entrySession !== session) continue
        const key = `${entrySession}\0${doc.id}`
        const entry = entriesByKey.get(key) ?? { id: doc.id, session: entrySession, claimDoc: null, reqDoc: null }
        entry.reqDoc = doc
        entriesByKey.set(key, entry)
      }
    }

    const pending = []
    for (const { id, session: entrySession, claimDoc, reqDoc } of entriesByKey.values()) {
      const resPath = this.resultPath(id, entrySession)
      const receipt = readJsonIfExists(resPath)
      if (receipt) continue

      const entryWorkspace = claimDoc?.workspace ?? reqDoc?.workspace ?? this.workspace
      pending.push({
        id,
        session: entrySession,
        workspace: entryWorkspace,
        requestHash: claimDoc?.requestHash ?? reqDoc?.requestHash ?? null,
        verdict: 'pending_reconciliation',
        label: '待对账',
        mayTreatAsUnexecuted: false,
        autoRetryWithNewIdAllowed: false,
        mustKeepOriginalId: true,
        hasClaim: Boolean(claimDoc),
        hasRequest: Boolean(reqDoc),
        hasReceipt: false,
        claimPath: claimDoc ? this.claimPath(id, entrySession) : null,
        requestPath: reqDoc ? this.requestPath(id, entrySession) : null,
        resultPath: resPath,
        claimedAt: claimDoc?.claimedAt ?? reqDoc?.claimedAt ?? null,
        pid: claimDoc?.pid ?? null,
      })
    }

    return pending
  }
}

const HOST_MEP_REGISTRY_KEY = Symbol.for('yuyu-bot.mep.registry')

function getHostMepRegistry() {
  if (!globalThis[HOST_MEP_REGISTRY_KEY]) {
    globalThis[HOST_MEP_REGISTRY_KEY] = new WeakMap()
  }
  return globalThis[HOST_MEP_REGISTRY_KEY]
}

export function getInstalledMep(ctx) {
  if (!ctx || typeof ctx !== 'object') return null
  const registry = getHostMepRegistry()
  return registry.get(ctx) ?? (ctx.root ? registry.get(ctx.root) : null) ?? null
}

export function install(rt) {
  const rootDir = rt.dshHome ?? rt.root ?? rt.home
  const stores = new Map()

  function getStore(botId, opts = {}) {
    assertValidId(botId, 'botId')
    const key = `${botId}:${opts.session ?? 'default'}:${opts.workspace ?? 'default'}`
    if (!stores.has(key)) {
      stores.set(key, new MepStatusStore({ rootDir, botId, ...opts }))
    }
    return stores.get(key)
  }

  rt.mep = {
    protocol: MEP_CORE_PROTOCOL,
    statusVersion: MEP_STATUS_VERSION,
    rootDir,
    createStatusStore: (opts) => new MepStatusStore({ rootDir, ...opts }),
    getStatusStore: getStore,
    atomicReplaceJson,
    atomicPublishExclusiveJson,
    hashCanonicalJson,
    readJsonIfExists,
    validateStatusDoc,
    evaluateStatusHealth,
    RECEIPT_STATUSES,
    UPSTREAM_ERROR_NEXT,
    LOCAL_REJECTED_NEXT,
    verifyZeroResidue,
    validateReceiptDoc,
    canAutoRetryReceipt,
    classifyOutcomeReceipt,
    initBotStatus(botId, params = {}, opts = {}) {
      return getStore(botId, opts).init(params)
    },
    writeBotStatus(botId, patch = {}, opts = {}) {
      const store = getStore(botId, opts)
      if (!readJsonIfExists(store.statusPath)) store.init()
      return store.writeStatus(patch)
    },
    advanceBotRevision(botId, params = {}, opts = {}) {
      const store = getStore(botId, opts)
      if (!readJsonIfExists(store.statusPath)) store.init()
      return store.advanceRevision(params)
    },
    readBotStatus(botId, opts = {}) {
      return getStore(botId, opts).readStatus()
    },
    evaluateBotStatus(botId, nowMs = Date.now(), staleMs = DEFAULT_STALE_MS, opts = {}) {
      return getStore(botId, opts).evaluateHealth(nowMs, staleMs)
    },
    inspectBotRequest(botId, rawRequest, opts = {}) {
      return getStore(botId, opts).inspectIdempotencyDecision(rawRequest)
    },
    submitBotRequest(botId, rawRequest, executor, opts = {}) {
      const store = getStore(botId, opts)
      if (!readJsonIfExists(store.statusPath)) store.init()
      return store.submitRequest(rawRequest, executor, opts)
    },
    readBotRequest(botId, requestId, opts = {}) {
      return getStore(botId, opts).readRequest(requestId, opts.session)
    },
    readBotReceipt(botId, requestId, opts = {}) {
      return getStore(botId, opts).readReceipt(requestId, opts.session)
    },
    scanBotPendingReconciliation(botId, filter = {}, opts = {}) {
      return getStore(botId, opts).scanPendingReconciliation(filter)
    },
  }

  const hostTarget = rt.ctx?.root ?? rt.ctx
  if (hostTarget && typeof hostTarget === 'object') {
    const registry = getHostMepRegistry()
    registry.set(hostTarget, rt.mep)
    rt.ctx?.effect?.(() => () => {
      if (registry.get(hostTarget) === rt.mep) registry.delete(hostTarget)
    }, 'yuyu-bot: mep')
  }

  // First-boot auto-init: when mep/bots/lead/status.json does not exist yet on a fresh machine,
  // create its directory and write an initial open status atomically. Never overwrite an existing
  // file (even if empty or malformed).
  if (typeof rt.dshHome === 'string' && rt.dshHome.trim()) {
    try {
      const leadDir = join(rt.dshHome, 'mep', 'bots', 'lead')
      const leadStatusPath = join(leadDir, 'status.json')
      if (!existsSync(leadStatusPath)) {
        mkdirSync(leadDir, { recursive: true })
        const initialDoc = {
          mep: 1,
          revision: 'rev-0',
          alive: Date.now(),
          state: 'open',
          beats: 0,
          note: '首次启动自动初始化',
        }
        const tmpPath = `${leadStatusPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
        writeFileSync(tmpPath, JSON.stringify(initialDoc) + '\n', { encoding: 'utf8', mode: 0o600 })
        renameSync(tmpPath, leadStatusPath)
      }
    } catch (err) {
      rt.warn?.('yuyu-bot: mep lead status auto-init failed: %s', err?.message ?? String(err))
    }
  }
}
