// ADE (Agent Deliverable Engineering): one task = one auditable changeset + evidence.
// Reuses bot.tasks[] from bot-tasks.js and attaches task.ade, providing:
//   - repoKey normalization (via --git-common-dir) & isolated git worktree lifecycle
//   - in-process synchronous write-set conflict reservation (activeLocks, no cross-process lock)
//   - 3-layer write-set defense (start-time atomic reject, tool-layer guard, settle-time audit)
//   - unified baseCommit changeset persistence under ~/.dsh/ade/tasks/<taskId>/ with triples
//   - independent review (ade_review / ade-task-review) with round + diffSha256 dual-factor binding
//   - rework loop (ade_rework) preserving round history
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix as pathPosix, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { claimsFor } from './claims.js'
import { replaceFile } from './files.js'
import { within } from './folders.js'
import { isActiveTask } from './threads.js'
import { output } from './tools.js'

const execFileAsync = promisify(execFile)

export const OS_WRITE_ISOLATION = 'NOT_AVAILABLE: 缺 OS 级写入隔离'

const GIT_MAX_BUFFER = 64 * 1024 * 1024
const MAX_ROUNDS = 3
const MERGE_UNAVAILABLE = 'NOT_AVAILABLE: git < 2.38'
const ACCEPTANCE_MAX = 1000
const DIFF_PAGE_MAX_BYTES = 128 * 1024
const DIFF_HEAD_BYTES = 8 * 1024
const COMMANDS_DEFAULT_LIMIT = 100
const COMMANDS_MAX_LIMIT = 200
const COMMANDS_MAX_BYTES = 64 * 1024
const REVIEW_FILE_RE = /^review-r\d+-\d+\.json$/
const GLOB_RE = /[*?[\]{}]/
const FULL_SHA_RE = /^[0-9a-f]{40}$/i

const FILE_TOOLS = {
  read: 'file_path',
  write: 'file_path',
  edit: 'file_path',
  read_image: 'file_path',
  str_replace_editor: 'path',
}
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'terminal_open', 'terminal_send'])
const REVIEWER_HINT_RE = /review|audit|qa|codex|审查|评审|复采|验收/i

const fold = text => (process.platform === 'linux' ? String(text) : String(text).toLowerCase())

function adeError(message, code, { httpStatus, exitCode, details } = {}) {
  return Object.assign(new Error(message), {
    code,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(details !== undefined ? { details } : {}),
  })
}

export function triplesOfBuffer(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ''), 'utf8')
  const lf = (raw.toString('utf8').match(/\n/g) ?? []).length
  const sha256 = createHash('sha256').update(raw).digest('hex')
  return { bytes: raw.length, lf, sha256 }
}

async function writeAtomic(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true })
  const temp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  try {
    await writeFile(temp, buf)
    await replaceFile(temp, filePath)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function readTriples(filePath) {
  const buf = await readFile(filePath)
  return { buf, ...triplesOfBuffer(buf) }
}

async function exists(path) {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function gitExec(cwd, args, { encoding = 'utf8', env } = {}) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    encoding,
    maxBuffer: GIT_MAX_BUFFER,
    ...(env ? { env } : {}),
  })
  return stdout
}

async function gitBuffer(cwd, args, { env } = {}) {
  const out = await gitExec(cwd, args, { encoding: 'buffer', env })
  return Buffer.isBuffer(out) ? out : Buffer.from(out)
}

async function gitResult(cwd, args, { env } = {}) {
  try {
    const stdout = await gitExec(cwd, args, { env })
    return { code: 0, stdout: String(stdout ?? ''), stderr: '' }
  } catch (error) {
    if (typeof error?.code === 'number') {
      return { code: error.code, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }
    }
    throw error
  }
}

function parseGitVersion(text) {
  const match = String(text).match(/git version (\d+)\.(\d+)(?:\.(\d+))?/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

function gitVersionAtLeast(version, major, minor) {
  if (!version) return false
  if (version[0] !== major) return version[0] > major
  return version[1] >= minor
}

async function commonGitDir(cwd) {
  const raw = (await gitExec(cwd, ['rev-parse', '--git-common-dir'])).trim()
  return isAbsolute(raw) ? raw : resolve(cwd, raw)
}

function parseMergeTreeConflicts(stdout) {
  const conflicts = []
  for (const line of String(stdout).split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || FULL_SHA_RE.test(trimmed)) continue
    if (trimmed.startsWith('Auto-merging ') || trimmed.startsWith('CONFLICT ')) continue
    conflicts.push(trimmed)
  }
  return [...new Set(conflicts)].sort()
}

// merge-tree writes its result tree into GIT_OBJECT_DIRECTORY. Point that at a
// temp dir and read the real objects through a read-only alternate so the
// source .git is not modified. Uncommitted work is hashed via a temp index
// (`git write-tree`) and that tree — not the task branch tip — is what is merged.
let probeQueue = Promise.resolve()

async function probeMerge(args) {
  const run = probeQueue.then(() => probeMergeNow(args))
  probeQueue = run.then(() => {}, () => {})
  return run
}

async function probeMergeNow({ repoRoot, wtPath, baseCommit }) {
  const currentHead = (await gitExec(repoRoot, ['rev-parse', 'HEAD'])).trim()
  const baseDrift = currentHead !== baseCommit
  const gitVersion = (await gitExec(repoRoot, ['--version'])).trim()
  if (!gitVersionAtLeast(parseGitVersion(gitVersion), 2, 38)) {
    return { baseDrift, mergeClean: MERGE_UNAVAILABLE, mergeConflicts: MERGE_UNAVAILABLE, gitVersion }
  }
  const objDir = join(tmpdir(), `ade-obj-${process.pid}-${randomBytes(4).toString('hex')}`)
  const tmpIndex = join(tmpdir(), `ade-midx-${process.pid}-${randomBytes(4).toString('hex')}`)
  await mkdir(objDir, { recursive: true })
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_OBJECT_DIRECTORY: objDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(await commonGitDir(wtPath), 'objects'),
    GIT_INDEX_FILE: tmpIndex,
  }
  try {
    await gitExec(wtPath, ['read-tree', 'HEAD'], { env })
    await gitExec(wtPath, ['add', '-A', '--', '.'], { env })
    const taskTree = (await gitExec(wtPath, ['write-tree'], { env })).trim()
    if (!FULL_SHA_RE.test(taskTree)) {
      throw adeError(`ADE merge-tree write-tree returned an invalid tree id: ${taskTree}`, 'bot/internal')
    }
    const mergeEnv = { ...env }
    delete mergeEnv.GIT_INDEX_FILE
    const merged = await gitResult(wtPath, [
      'merge-tree', '--write-tree', '--name-only', `--merge-base=${baseCommit}`, currentHead, taskTree,
    ], { env: mergeEnv })
    if (merged.code !== 0 && merged.code !== 1) {
      throw adeError(
        `ADE merge-tree failed (exit ${merged.code}): ${(merged.stderr || merged.stdout).trim()}`,
        'bot/internal',
      )
    }
    return {
      baseDrift,
      mergeClean: merged.code === 0,
      mergeConflicts: parseMergeTreeConflicts(merged.stdout),
      gitVersion,
    }
  } finally {
    await unlink(tmpIndex).catch(() => {})
    await unlink(`${tmpIndex}.lock`).catch(() => {})
    await rm(objDir, { recursive: true, force: true }).catch(() => {})
  }
}

function withinPosix(inner, outer) {
  const a = fold(inner)
  const b = fold(outer)
  if (b === '.') return true
  return a === b || a.startsWith(`${b}/`)
}

function staticPrefix(pattern) {
  if (!GLOB_RE.test(pattern)) return pattern
  const idx = pattern.search(GLOB_RE)
  const head = pattern.slice(0, idx)
  if (head === '') return '.'
  if (head.endsWith('/')) {
    const trimmed = head.replace(/\/+$/, '')
    return trimmed === '' ? '.' : trimmed
  }
  const slash = head.lastIndexOf('/')
  if (slash <= 0) return '.'
  return head.slice(0, slash)
}

function globToRegExp(pattern) {
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1)
      if (close === -1) {
        out += '\\['
      } else {
        let cls = pattern.slice(i + 1, close)
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
        out += `[${cls}]`
        i = close
      }
    } else if (ch === '{') {
      const close = pattern.indexOf('}', i + 1)
      if (close === -1) {
        out += '\\{'
      } else {
        const parts = pattern.slice(i + 1, close).split(',').map(part => part.replace(/[.+^$|()\\]/g, '\\$&'))
        out += `(?:${parts.join('|')})`
        i = close
      }
    } else if ('.+^$|()\\'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  out += '$'
  return new RegExp(out, process.platform === 'linux' ? '' : 'i')
}

export function normalizeWriteSet(_repoRoot, patterns) {
  if (!Array.isArray(patterns)) {
    throw adeError('ADE writeSet must be an array of relative paths ([] for read-only).', 'bot/invalid', { httpStatus: 400 })
  }
  const seen = new Set()
  const result = []
  for (const raw of patterns) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw adeError('Every writeSet entry must be a non-empty relative path string.', 'bot/invalid', { httpStatus: 400 })
    }
    const slashed = raw.trim().replace(/\\/g, '/')
    if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
      throw adeError(`ADE writeSet path "${raw}" must be relative to repoRoot (no absolute paths).`, 'bot/invalid', { httpStatus: 400 })
    }
    const stripped = slashed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
    const norm = pathPosix.normalize(stripped === '' ? '.' : stripped).replace(/\/+$/, '') || '.'
    if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
      throw adeError(`ADE writeSet path "${raw}" escapes repoRoot.`, 'bot/invalid', { httpStatus: 400 })
    }
    const key = fold(norm)
    if (!seen.has(key)) {
      seen.add(key)
      result.push(norm)
    }
  }
  return result
}

export function intersectsWriteSet(setA, setB) {
  if (!Array.isArray(setA) || !Array.isArray(setB) || setA.length === 0 || setB.length === 0) return false
  for (const a of setA) {
    for (const b of setB) {
      if (!GLOB_RE.test(a) && !GLOB_RE.test(b)) {
        if (withinPosix(a, b) || withinPosix(b, a)) return true
      } else {
        const pa = staticPrefix(a)
        const pb = staticPrefix(b)
        if (withinPosix(pa, pb) || withinPosix(pb, pa)) return true
      }
    }
  }
  return false
}

export function matchesWriteSet(relPath, writeSet) {
  if (!Array.isArray(writeSet) || writeSet.length === 0) return false
  const raw = String(relPath ?? '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (raw === '' || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) return false
  const norm = pathPosix.normalize(raw)
  if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return false
  for (const pattern of writeSet) {
    if (!GLOB_RE.test(pattern)) {
      if (withinPosix(norm, pattern)) return true
    } else if (globToRegExp(pattern).test(norm)) {
      return true
    }
  }
  return false
}

export async function resolveRepoIdentity(inputRepo) {
  const candidate = String(inputRepo ?? '').trim()
  if (candidate === '') {
    throw adeError('ADE task requires a valid Git repository path.', 'bot/invalid', { httpStatus: 400 })
  }
  if (!await isDirectory(candidate)) {
    throw adeError(`ADE repo path does not exist or is not a directory: ${candidate}`, 'bot/invalid', { httpStatus: 400 })
  }
  let topRaw
  try {
    topRaw = (await gitExec(candidate, ['rev-parse', '--show-toplevel'])).trim()
  } catch (error) {
    throw adeError(`Not a Git repository: ${candidate} (${error?.stderr?.trim() || error?.message || 'git failed'})`, 'bot/invalid', { httpStatus: 400 })
  }
  const repoRoot = await realpath(topRaw).catch(() => resolve(topRaw))
  let commonRaw
  try {
    commonRaw = (await gitExec(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
  } catch {
    const relCommon = (await gitExec(repoRoot, ['rev-parse', '--git-common-dir'])).trim()
    commonRaw = resolve(repoRoot, relCommon)
  }
  const repoKey = await realpath(commonRaw).catch(() => resolve(commonRaw))
  let baseCommit
  try {
    baseCommit = (await gitExec(repoRoot, ['rev-parse', 'HEAD'])).trim()
  } catch {
    throw adeError(`Git repository at ${repoRoot} has no HEAD commit.`, 'bot/invalid', { httpStatus: 400 })
  }
  if (!FULL_SHA_RE.test(baseCommit)) {
    throw adeError(`Invalid HEAD commit in ${repoRoot}: ${baseCommit}`, 'bot/invalid', { httpStatus: 400 })
  }
  return { repoRoot, repoKey, baseCommit }
}

export function parsePorcelainZ(buf) {
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '')
  const parts = raw.split('\0')
  const entries = {}
  const lines = []
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]
    if (token === '') continue
    const code = token.slice(0, 2)
    const file = token.slice(3).replace(/\\/g, '/')
    if (file === '.ade-worktrees' || file.startsWith('.ade-worktrees/')) continue
    entries[file] = code
    lines.push(`${code} ${file}`)
    if ((code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') && i + 1 < parts.length) {
      i += 1
      const orig = parts[i].replace(/\\/g, '/')
      if (orig !== '' && orig !== '.ade-worktrees' && !orig.startsWith('.ade-worktrees/')) {
        entries[orig] = entries[orig] ?? code
      }
    }
  }
  lines.sort()
  return { entries, statusPorcelain: lines.join('\n') }
}

export function parseNameStatusZ(buf) {
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '')
  const parts = raw.split('\0')
  const items = []
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i]
    if (!code) continue
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = (parts[i + 1] ?? '').replace(/\\/g, '/')
      const newPath = (parts[i + 2] ?? '').replace(/\\/g, '/')
      i += 2
      if (newPath) items.push({ status: code[0], path: newPath, oldPath })
    } else {
      const path = (parts[i + 1] ?? '').replace(/\\/g, '/')
      i += 1
      if (path) items.push({ status: code[0], path })
    }
  }
  return items
}

export function parseNumstatZ(buf) {
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '')
  const parts = raw.split('\0')
  const map = new Map()
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]
    if (!token) continue
    const firstTab = token.indexOf('\t')
    const secondTab = firstTab === -1 ? -1 : token.indexOf('\t', firstTab + 1)
    if (firstTab === -1 || secondTab === -1) continue
    const addRaw = token.slice(0, firstTab)
    const delRaw = token.slice(firstTab + 1, secondTab)
    const rest = token.slice(secondTab + 1)
    const added = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0
    const deleted = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0
    if (rest === '') {
      // Rename/copy entry: followed by oldPath\0newPath\0
      const _oldPath = (parts[i + 1] ?? '').replace(/\\/g, '/')
      const newPath = (parts[i + 2] ?? '').replace(/\\/g, '/')
      i += 2
      if (newPath) map.set(newPath, { added, deleted })
    } else {
      map.set(rest.replace(/\\/g, '/'), { added, deleted })
    }
  }
  return map
}

async function fingerprintPath(fullPath) {
  let info
  try {
    info = await lstat(fullPath)
  } catch {
    return null
  }
  if (info.isSymbolicLink()) {
    const target = await readlink(fullPath).catch(() => '')
    return `symlink:${createHash('sha256').update(target).digest('hex')}`
  }
  if (info.isDirectory()) return 'dir'
  const buf = await readFile(fullPath)
  return createHash('sha256').update(buf).digest('hex')
}

export async function captureRepoSnapshot(repoRoot) {
  const head = (await gitExec(repoRoot, ['rev-parse', 'HEAD'])).trim()
  const statusBuf = await gitBuffer(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const { entries: statusEntries, statusPorcelain } = parsePorcelainZ(statusBuf)
  const dirtyFingerprints = {}
  for (const rel of Object.keys(statusEntries).sort()) {
    dirtyFingerprints[rel] = await fingerprintPath(join(repoRoot, rel))
  }
  const diffHeadBuf = await gitBuffer(repoRoot, ['diff', 'HEAD', '--binary'])
  const diffCachedBuf = await gitBuffer(repoRoot, ['diff', '--cached', '--binary'])
  return {
    head,
    statusPorcelain,
    statusEntries,
    dirtyFingerprints,
    diffHeadSha256: createHash('sha256').update(diffHeadBuf).digest('hex'),
    diffCachedSha256: createHash('sha256').update(diffCachedBuf).digest('hex'),
  }
}

export function diffRepoSnapshots(baseline, current) {
  const anomalies = new Set()
  if (!baseline || !current) return []
  if (baseline.head !== current.head) {
    anomalies.add(`HEAD(${String(baseline.head).slice(0, 8)}->${String(current.head).slice(0, 8)})`)
  }
  const allPaths = new Set([
    ...Object.keys(baseline.statusEntries ?? {}),
    ...Object.keys(current.statusEntries ?? {}),
    ...Object.keys(baseline.dirtyFingerprints ?? {}),
    ...Object.keys(current.dirtyFingerprints ?? {}),
  ])
  for (const rel of allPaths) {
    const prevCode = baseline.statusEntries?.[rel]
    const nextCode = current.statusEntries?.[rel]
    const prevFp = baseline.dirtyFingerprints?.[rel]
    const nextFp = current.dirtyFingerprints?.[rel]
    if (prevCode !== nextCode || prevFp !== nextFp) {
      anomalies.add(rel)
    }
  }
  if (anomalies.size === 0) {
    if (baseline.diffHeadSha256 !== current.diffHeadSha256 || baseline.diffCachedSha256 !== current.diffCachedSha256) {
      anomalies.add('repo:diff-changed')
    }
  }
  return [...anomalies].sort()
}

function collectStrings(value) {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(collectStrings)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(collectStrings)
  return []
}

function tokenizeCommand(text) {
  const tokens = []
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s"'|;&<>()]+)/g
  let match
  while ((match = re.exec(text)) !== null) {
    const tok = match[1] ?? match[2] ?? match[3] ?? ''
    if (tok !== '') tokens.push(tok)
  }
  return tokens
}

function isLikelyPathToken(token) {
  if (!token || token.startsWith('-')) return false
  if (/^https?:\/\//i.test(token)) return false
  return token.includes('/') || token.includes('\\') || token === '~' || token.startsWith('~/')
}

export function install(rt) {
  const { ctx, state } = rt

  // In-process synchronous lock table (Section 4.2, no cross-process lock).
  /** @type {Map<string, {taskId:string, repoKey:string, writeSet:string[], ownerBotId:string, ownerName:string, phase:'reserving'|'active'}>} */
  const activeLocks = new Map()

  const adeRootDir = () => join(rt.dshHome, 'ade')
  const changesetDirOf = taskId => join(adeRootDir(), 'tasks', taskId)
  const hasActiveLock = taskId => activeLocks.has(taskId)
  const redactText = text => (typeof rt.redactSecrets === 'function' ? rt.redactSecrets(String(text ?? '')) : String(text ?? ''))

  const realOf = async (p) => {
    if (typeof rt.realBeyond === 'function') return rt.realBeyond(resolve(p))
    return realpath(resolve(p)).catch(() => resolve(p))
  }

  const spellings = async (p) => [...new Set([fold(resolve(p)), fold(await realOf(p))])]

  // Stage A (read-only): resolve repo identity, normalize writeSet, check folder guardrails, snapshot baseline.
  async function prepareTask({ bot, room, repo, writeSet, acceptance, reviewers, exec, fromSessionId }) {
    const acceptText = String(acceptance ?? '').trim()
    if (acceptText === '' || acceptText.length > ACCEPTANCE_MAX) {
      throw adeError(`ADE acceptance criteria is required and must be at most ${ACCEPTANCE_MAX} characters.`, 'bot/invalid', { httpStatus: 400 })
    }
    const repoInput = repo !== undefined && String(repo).trim() !== ''
      ? String(repo).trim()
      : (room?.workDir ?? bot.workDir ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.())
    const { repoRoot, repoKey, baseCommit } = await resolveRepoIdentity(repoInput)
    const normalizedWriteSet = normalizeWriteSet(repoRoot, writeSet)

    let normalizedReviewers
    if (reviewers !== undefined) {
      if (!Array.isArray(reviewers)) {
        throw adeError('ADE reviewers must be an array of botIds.', 'bot/invalid', { httpStatus: 400 })
      }
      normalizedReviewers = [...new Set(reviewers.map(item => String(item ?? '').trim()).filter(Boolean))]
    }

    const scopeRoot = room?.workDir ?? bot.workDir ?? rt.teamFolder?.() ?? rt.defaultTeamFolder?.()
    if (!scopeRoot) {
      throw adeError('Cannot resolve worktree scopeRoot for ADE task.', 'bot/invalid', { httpStatus: 400 })
    }
    const realScope = await realOf(scopeRoot)
    if (room?.workDir !== undefined) {
      const realRoom = await realOf(room.workDir)
      if (!within(fold(realScope), fold(realRoom))) {
        throw adeError(`Every member of "${room.name}" works in ${room.workDir} here, so ADE worktrees in this group must stay inside it.`, 'bot/invalid', { httpStatus: 400 })
      }
    }
    if (bot.private === true && bot.workDir !== undefined) {
      const realOwn = await realOf(bot.workDir)
      if (!within(fold(realScope), fold(realOwn))) {
        throw adeError(`${bot.name} is a private Bot and its ADE worktrees must stay inside ${bot.workDir}.`, 'bot/invalid', { httpStatus: 400 })
      }
    }
    const defaultTeam = rt.defaultTeamFolder?.()
    const realDefaultTeam = defaultTeam ? await realOf(defaultTeam) : undefined
    const isDefaultTeamFallback = rt.teamFolder?.() === undefined && realDefaultTeam !== undefined && within(fold(realScope), fold(realDefaultTeam))
    if (!isDefaultTeamFallback && await rt.inData?.(realScope)) {
      throw adeError('An ADE worktree cannot live inside the DSH or DS Bot data folder.', 'bot/invalid', { httpStatus: 400 })
    }
    const clash = await rt.privateClash?.(realScope, { except: bot.id })
    if (clash !== undefined) {
      throw adeError(`${realScope} is in or around the folder of ${clash.name}, a private Bot, so this ADE task cannot work there.`, 'bot/invalid', { httpStatus: 400 })
    }
    const alreadyApproved = (room?.workDir !== undefined && within(fold(realScope), fold(await realOf(room.workDir))))
      || (bot.workDir !== undefined && within(fold(realScope), fold(await realOf(bot.workDir))))
    if (!alreadyApproved && exec !== undefined && typeof rt.approveFolder === 'function') {
      await rt.approveFolder(exec, {
        path: realScope,
        sessions: [fromSessionId],
        who: { en: `${bot.name}'s ADE task`, zh: `${bot.name} 的 ADE 任务` },
      })
    }

    const repoBaseline = await captureRepoSnapshot(repoRoot)
    return {
      repoRoot,
      repoKey,
      baseCommit,
      writeSet: normalizedWriteSet,
      acceptance: acceptText,
      ...(normalizedReviewers !== undefined ? { reviewers: normalizedReviewers } : {}),
      scopeRoot: realScope,
      repoBaseline,
    }
  }

  // Stage B (SYNCHRONOUS single tick — ZERO await): check conflicts by repoKey and atomically reserve.
  function tryReserveWriteSet(taskId, repoKey, writeSet, owner) {
    if (activeLocks.has(taskId)) {
      throw adeError(`Task ${taskId} already holds an active ADE lock.`, 'bot/ade-conflict', { httpStatus: 409, exitCode: 49 })
    }
    const targetKey = fold(repoKey)
    for (const lock of activeLocks.values()) {
      if (fold(lock.repoKey) !== targetKey) continue
      if (intersectsWriteSet(writeSet, lock.writeSet)) {
        throw adeError(
          `ADE_WRITESET_CONFLICT: writeSet [${writeSet.join(', ')}] intersects active task ${lock.taskId} (owner: ${lock.ownerName}, writeSet: [${lock.writeSet.join(', ')}]). Parallel execution rejected.`,
          'bot/ade-conflict',
          {
            httpStatus: 409,
            exitCode: 49,
            details: {
              conflictTaskId: lock.taskId,
              conflictOwner: lock.ownerName,
              conflictWriteSet: [...lock.writeSet],
              requestedWriteSet: [...writeSet],
              repoKey,
            },
          },
        )
      }
    }
    activeLocks.set(taskId, {
      taskId,
      repoKey,
      writeSet: [...writeSet],
      ownerBotId: owner.botId,
      ownerName: owner.name,
      phase: 'reserving',
    })
  }

  function activateWriteSet(taskId) {
    const lock = activeLocks.get(taskId)
    if (lock !== undefined) lock.phase = 'active'
  }

  function releaseWriteSet(taskId) {
    activeLocks.delete(taskId)
  }

  async function ensureExcludeForWorktrees(repoKey) {
    const excludeFile = join(repoKey, 'info', 'exclude')
    await mkdir(dirname(excludeFile), { recursive: true })
    let existing = ''
    try {
      existing = await readFile(excludeFile, 'utf8')
    } catch {
      existing = ''
    }
    const lines = existing.split(/\r?\n/).map(line => line.trim())
    if (!lines.includes('.ade-worktrees/') && !lines.includes('.ade-worktrees')) {
      const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n'
      await writeFile(excludeFile, `${existing}${prefix}.ade-worktrees/\n`, 'utf8')
    }
  }

  async function createWorktree(taskId, prepared) {
    const wtRoot = join(prepared.scopeRoot, '.ade-worktrees')
    const wtPath = join(wtRoot, taskId)
    const branch = `ade/${taskId}`
    const realRepo = await realOf(prepared.repoRoot)
    const realWtRoot = await realOf(wtRoot)
    if (within(fold(realWtRoot), fold(realRepo))) {
      await ensureExcludeForWorktrees(prepared.repoKey)
    }
    await mkdir(wtRoot, { recursive: true })
    await gitExec(prepared.repoRoot, ['worktree', 'add', '-b', branch, wtPath, prepared.baseCommit])
    const realWtPath = await realpath(wtPath).catch(() => resolve(wtPath))
    return { path: realWtPath, branch }
  }

  async function cleanupPartialWorktree(repoRoot, wtPath, branch) {
    if (wtPath) {
      await gitExec(repoRoot, ['worktree', 'remove', '--force', wtPath]).catch(async () => {
        await rm(wtPath, { recursive: true, force: true }).catch(() => {})
        await gitExec(repoRoot, ['worktree', 'prune']).catch(() => {})
      })
    }
    if (branch) {
      await gitExec(repoRoot, ['branch', '-D', branch]).catch(() => {})
    }
  }

  function buildTaskAdeMeta(taskId, prepared, wt, owner) {
    return {
      version: 1,
      round: 1,
      owner: { botId: owner.botId, name: owner.name },
      repoRoot: prepared.repoRoot,
      repoKey: prepared.repoKey,
      baseCommit: prepared.baseCommit,
      writeSet: [...prepared.writeSet],
      acceptance: prepared.acceptance,
      ...(prepared.reviewers !== undefined ? { reviewers: [...prepared.reviewers] } : {}),
      worktree: {
        path: wt.path,
        branch: wt.branch,
        state: 'active',
      },
      changesetDir: changesetDirOf(taskId),
      state: 'running',
      verdict: { status: 'pending' },
      _repoBaseline: prepared.repoBaseline,
      _integrity: {},
    }
  }

  async function recordIntegrity(adeMeta, dir, relPaths) {
    adeMeta._integrity ??= {}
    for (const rel of relPaths) {
      const full = join(dir, rel)
      if (await exists(full)) {
        const { sha256 } = await readTriples(full)
        adeMeta._integrity[rel] = sha256
      }
    }
  }

  async function verifyIntegrity(adeMeta) {
    const anomalies = []
    const dir = adeMeta?.changesetDir
    const expected = adeMeta?._integrity ?? {}
    if (!dir) return anomalies
    for (const [rel, sha] of Object.entries(expected)) {
      const full = join(dir, rel)
      if (!await exists(full)) {
        anomalies.push(`evidence:${rel}:missing`)
        continue
      }
      const { sha256 } = await readTriples(full)
      if (sha256 !== sha) {
        anomalies.push(`evidence:${rel}:tampered`)
      }
    }
    return anomalies
  }

  async function initChangeset(taskId, adeMeta, { title, brief }) {
    const dir = adeMeta.changesetDir
    await mkdir(join(dir, 'evidence'), { recursive: true })
    const now = Date.now()
    const sampledAt = new Date(now).toISOString()
    const manifest = {
      version: 1,
      taskId,
      title,
      brief,
      round: adeMeta.round,
      owner: adeMeta.owner,
      repoRoot: adeMeta.repoRoot,
      repoKey: adeMeta.repoKey,
      baseCommit: adeMeta.baseCommit,
      headCommit: adeMeta.baseCommit,
      writeSet: [...adeMeta.writeSet],
      acceptance: adeMeta.acceptance,
      ...(adeMeta.reviewers !== undefined ? { reviewers: [...adeMeta.reviewers] } : {}),
      worktree: { ...adeMeta.worktree },
      state: adeMeta.state,
      osWriteIsolation: OS_WRITE_ISOLATION,
      sampledAt,
      sampledAtMs: now,
      diff: null,
      files: [],
      evidence: [],
      rounds: [],
      verdict: { ...adeMeta.verdict },
    }
    const manifestPath = join(dir, 'manifest.json')
    await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    await recordIntegrity(adeMeta, dir, ['manifest.json'])
    return manifest
  }

  async function collectCommandsJsonl(task) {
    let events = ctx.get?.('agents')?.get(task.sessionId)?.session?.snapshotEvents?.()
    if (!Array.isArray(events)) {
      try {
        const page = await ctx.sessionController.page({ address: { kind: 'session', sessionId: task.sessionId }, maxMessages: 500 }, AbortSignal.timeout(4000))
        events = page.records.map(record => record.event)
      } catch {
        events = []
      }
    }
    const pending = new Map()
    const rows = []
    let hadAnyTool = false
    for (const ev of events) {
      const type = ev?.type
      const data = ev?.data ?? {}
      if (type === 'tool/call') {
        hadAnyTool = true
        const toolName = data.name ?? data.tool ?? data.toolName
        if (!SHELL_TOOLS.has(toolName)) continue
        const callId = data.callId ?? data.id ?? `${ev.seq ?? rows.length}`
        const args = data.args ?? data.input ?? data.arguments ?? {}
        const rawCmd = typeof args === 'string'
          ? args
          : String(args.command ?? args.cmd ?? args.script ?? args.input ?? JSON.stringify(args))
        pending.set(callId, {
          callId,
          tool: toolName,
          command: redactText(rawCmd).slice(0, 2000),
          startedAt: ev.timestamp ?? data.timestamp ?? Date.now(),
        })
      } else if (type === 'tool/result') {
        hadAnyTool = true
        const callId = data.callId ?? data.id
        const started = pending.get(callId)
        if (!started) continue
        pending.delete(callId)
        const endedAt = ev.timestamp ?? data.timestamp ?? Date.now()
        const exitCode = Number.isInteger(data.exitCode)
          ? data.exitCode
          : Number.isInteger(data.result?.exitCode)
            ? data.result.exitCode
            : (data.ok === false || data.isError === true ? 1 : 0)
        rows.push({
          ts: new Date(started.startedAt).toISOString(),
          tool: started.tool,
          callId: started.callId,
          command: started.command,
          exitCode,
          durationMs: Math.max(0, endedAt - started.startedAt),
          ok: exitCode === 0 && data.ok !== false && data.isError !== true,
        })
      }
    }
    for (const leftover of pending.values()) {
      rows.push({
        ts: new Date(leftover.startedAt).toISOString(),
        tool: leftover.tool,
        callId: leftover.callId,
        command: leftover.command,
        exitCode: null,
        durationMs: null,
        ok: false,
      })
    }
    const jsonl = rows.map(row => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '')
    return { rows, jsonl, hadAnyTool }
  }

  async function sampleUnifiedWorktreeDiff(wtPath, baseCommit) {
    const headCommit = (await gitExec(wtPath, ['rev-parse', 'HEAD'])).trim()
    const realIndexRaw = (await gitExec(wtPath, ['rev-parse', '--git-path', 'index'])).trim()
    const realIndex = isAbsolute(realIndexRaw) ? realIndexRaw : resolve(wtPath, realIndexRaw)
    const tmpIndex = join(tmpdir(), `ade-idx-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`)
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
    try {
      if (await exists(realIndex)) {
        await copyFile(realIndex, tmpIndex)
      }
      const untrackedBuf = await gitBuffer(wtPath, ['ls-files', '--others', '--exclude-standard', '-z'])
      const untracked = untrackedBuf.toString('utf8').split('\0').filter(Boolean)
      for (let i = 0; i < untracked.length; i += 100) {
        const chunk = untracked.slice(i, i + 100)
        await gitExec(wtPath, ['add', '-N', '--', ...chunk], { env })
      }
      const nameStatusBuf = await gitBuffer(wtPath, ['diff', '--name-status', '-z', baseCommit], { env })
      const numstatBuf = await gitBuffer(wtPath, ['diff', '--numstat', '-z', baseCommit], { env })
      const diffBuf = await gitBuffer(wtPath, ['diff', '--binary', baseCommit], { env })
      const nameEntries = parseNameStatusZ(nameStatusBuf)
      const numstatMap = parseNumstatZ(numstatBuf)
      const files = []
      for (const entry of nameEntries) {
        const counts = numstatMap.get(entry.path) ?? { added: 0, deleted: 0 }
        if (entry.status === 'D') {
          files.push({
            path: entry.path,
            ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
            status: entry.status,
            added: counts.added,
            deleted: counts.deleted,
            bytes: 0,
            lf: 0,
            sha256: null,
          })
        } else {
          const abs = join(wtPath, entry.path)
          let stats = { bytes: 0, lf: 0, sha256: null }
          try {
            const info = await lstat(abs)
            if (info.isFile()) {
              stats = triplesOfBuffer(await readFile(abs))
            } else if (info.isSymbolicLink()) {
              stats = triplesOfBuffer(Buffer.from(await readlink(abs), 'utf8'))
            }
          } catch {
            stats = { bytes: 0, lf: 0, sha256: null }
          }
          files.push({
            path: entry.path,
            ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
            status: entry.status,
            added: counts.added,
            deleted: counts.deleted,
            ...stats,
          })
        }
      }
      return { headCommit, diffBuf, files }
    } finally {
      await unlink(tmpIndex).catch(() => {})
    }
  }

  async function archiveRoundSnapshot(adeMeta, roundNum) {
    const dir = adeMeta.changesetDir
    const roundDir = join(dir, 'evidence', 'rounds', `r${roundNum}`)
    if (await exists(roundDir)) return
    await mkdir(roundDir, { recursive: true })
    const copies = [
      ['change.diff', 'change.diff'],
      ['manifest.json', 'manifest.json'],
      [join('evidence', 'claims.json'), 'claims.json'],
      [join('evidence', 'commands.jsonl'), 'commands.jsonl'],
    ]
    for (const [srcRel, dstName] of copies) {
      const src = join(dir, srcRel)
      if (await exists(src)) {
        await copyFile(src, join(roundDir, dstName))
      }
    }
  }

  async function readExistingManifest(dir) {
    try {
      return JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
    } catch {
      return null
    }
  }

  async function finalizeChangeset(bot, task, outcome, { text = '', error } = {}) {
    const ade = task?.ade
    if (!ade) return undefined
    const dir = ade.changesetDir
    const evidenceDir = join(dir, 'evidence')
    await mkdir(evidenceDir, { recursive: true })

    // Verify existing changeset files were not tampered with externally BEFORE overwriting.
    const evidenceTamper = await verifyIntegrity(ade)

    const now = Date.now()
    const sampledAt = new Date(now).toISOString()
    const wtPath = ade.worktree.path
    const wtPresent = await isDirectory(wtPath)

    let headCommit = ade.baseCommit
    let diffBuf = Buffer.alloc(0)
    let files = []
    if (wtPresent) {
      const sampled = await sampleUnifiedWorktreeDiff(wtPath, ade.baseCommit)
      headCommit = sampled.headCommit
      diffBuf = sampled.diffBuf
      files = sampled.files
    } else {
      ade.worktree.state = 'removed'
    }

    let mergeProbe = null
    if (wtPresent && await isDirectory(ade.repoRoot)) {
      mergeProbe = await probeMerge({ repoRoot: ade.repoRoot, wtPath, baseCommit: ade.baseCommit })
      ade.mergeProbe = mergeProbe
    } else {
      delete ade.mergeProbe
    }

    // In-tree writeSet audit (covering committed + staged + unstaged + untracked + renames).
    const outOfWriteSetSet = new Set()
    for (const file of files) {
      if (!matchesWriteSet(file.path, ade.writeSet)) outOfWriteSetSet.add(file.path)
      if (file.oldPath && !matchesWriteSet(file.oldPath, ade.writeSet)) outOfWriteSetSet.add(file.oldPath)
    }
    const outOfWriteSet = [...outOfWriteSetSet].sort()

    // Outside-tree audit: main repo baseline vs current (including already-dirty content sha256 changes) + evidence integrity.
    let repoAnomalies = []
    if (await isDirectory(ade.repoRoot)) {
      const currentRepoSnap = await captureRepoSnapshot(ade.repoRoot)
      repoAnomalies = diffRepoSnapshots(ade._repoBaseline, currentRepoSnap)
    }
    const outsideTreeWrites = [...new Set([...repoAnomalies, ...evidenceTamper])].sort()

    // Write change.diff atomically and read raw Buffer back to compute triples.
    const diffPath = join(dir, 'change.diff')
    await writeAtomic(diffPath, diffBuf)
    const { bytes: diffBytes, lf: diffLf, sha256: diffSha256 } = await readTriples(diffPath)
    const diffTriples = { bytes: diffBytes, lf: diffLf, sha256: diffSha256 }

    // Write evidence/commands.jsonl
    const { rows: commandRows, jsonl: commandsJsonl, hadAnyTool } = await collectCommandsJsonl(task)
    const commandsPath = join(evidenceDir, 'commands.jsonl')
    await writeAtomic(commandsPath, commandsJsonl)
    const commandsTriples = await readTriples(commandsPath)

    // Collect claims.js + changes.js
    const claimsResult = claimsFor({ text, base: wtPresent ? wtPath : ade.repoRoot, worked: hadAnyTool })
    const turnChanges = await rt.turnChanges?.(task.sessionId).catch(() => undefined)
    const claimsPayload = {
      taskId: task.id,
      round: ade.round,
      sampledAt,
      sampledAtMs: now,
      osWriteIsolation: OS_WRITE_ISOLATION,
      claims: claimsResult ?? {},
      missingFileRefs: claimsResult?.missingFiles ?? [],
      inProgressClaim: claimsResult?.inProgress === true,
      turnChanges: turnChanges ?? null,
      audit: {
        baseCommit: ade.baseCommit,
        headCommit,
        writeSet: [...ade.writeSet],
        outOfWriteSet,
        outsideTreeWrites,
        osWriteIsolation: OS_WRITE_ISOLATION,
      },
    }
    const claimsPath = join(evidenceDir, 'claims.json')
    await writeAtomic(claimsPath, `${JSON.stringify(claimsPayload, null, 2)}\n`)
    const claimsTriples = await readTriples(claimsPath)

    // Non-completed outcome: write evidence/failure-state.txt
    let failureEntry = null
    if (outcome !== 'completed') {
      let wtStatus = '(worktree missing)'
      if (wtPresent) {
        wtStatus = await gitExec(wtPath, ['status', '--porcelain=v1']).catch(err => `(git status failed: ${err?.message})`)
      }
      const failureText = [
        `taskId: ${task.id}`,
        `round: ${ade.round}`,
        `outcome: ${outcome}`,
        `sampledAt: ${sampledAt}`,
        `baseCommit: ${ade.baseCommit}`,
        `headCommit: ${headCommit}`,
        `error: ${error ?? task.error ?? ''}`,
        '',
        '--- git status --porcelain=v1 ---',
        wtStatus.trimEnd(),
        '',
      ].join('\n')
      const failurePath = join(evidenceDir, 'failure-state.txt')
      await writeAtomic(failurePath, failureText)
      const failTriples = await readTriples(failurePath)
      failureEntry = {
        path: 'evidence/failure-state.txt',
        bytes: failTriples.bytes,
        lf: failTriples.lf,
        sha256: failTriples.sha256,
        sampledAt,
      }
    }

    // Update task.ade.audit, state, verdict, diffSha256
    ade.diffSha256 = diffSha256
    ade.audit = {
      outOfWriteSet,
      outsideTreeWrites,
      missingFileRefs: claimsResult?.missingFiles ?? [],
      inProgressClaim: claimsResult?.inProgress === true,
      osWriteIsolation: OS_WRITE_ISOLATION,
    }

    if (outcome === 'completed') {
      if (outOfWriteSet.length > 0 || outsideTreeWrites.length > 0) {
        const badFiles = [...outOfWriteSet, ...outsideTreeWrites]
        ade.state = 'rework'
        ade.verdict = {
          status: 'rework',
          round: ade.round,
          diffSha256,
          reviewerId: 'system:writeset-audit',
          reviewerName: 'System Audit',
          reviewChannel: 'system',
          note: `ADE_WRITESET_AUDIT_REWORK: out-of-scope or outside-tree writes detected relative to ${ade.baseCommit}: [${badFiles.join(', ')}].`,
          at: now,
        }
      } else {
        ade.state = 'ready_for_review'
        ade.verdict = { status: 'pending' }
      }
    } else {
      ade.state = outcome
    }

    const prevManifest = await readExistingManifest(dir)
    const priorReviews = (prevManifest?.evidence ?? []).filter(item => typeof item?.path === 'string' && item.path.startsWith('evidence/review-'))
    const evidenceIndex = [
      { path: 'evidence/claims.json', bytes: claimsTriples.bytes, lf: claimsTriples.lf, sha256: claimsTriples.sha256, sampledAt },
      { path: 'evidence/commands.jsonl', bytes: commandsTriples.bytes, lf: commandsTriples.lf, sha256: commandsTriples.sha256, sampledAt, count: commandRows.length },
      ...(failureEntry ? [failureEntry] : []),
      ...priorReviews,
    ]
    const rounds = Array.isArray(prevManifest?.rounds) ? prevManifest.rounds.filter(r => r?.round !== ade.round) : []
    const previousRound = rounds
      .filter(item => typeof item?.round === 'number' && item.round < ade.round && typeof item.diff?.sha256 === 'string')
      .sort((a, b) => b.round - a.round)[0]
    const plateau = previousRound !== undefined && previousRound.diff.sha256 === diffSha256
    if (plateau) ade.plateau = true
    else delete ade.plateau
    const forceFields = ade.roundForce?.round === ade.round
      ? { forcedBy: ade.roundForce.forcedBy, forcedAt: ade.roundForce.forcedAt, reason: ade.roundForce.reason }
      : {}
    const mergeFields = mergeProbe
      ? { baseDrift: mergeProbe.baseDrift, mergeClean: mergeProbe.mergeClean, mergeConflicts: mergeProbe.mergeConflicts }
      : {}
    rounds.push({
      round: ade.round,
      outcome,
      state: ade.state,
      headCommit,
      diff: diffTriples,
      filesCount: files.length,
      outOfWriteSet,
      outsideTreeWrites,
      sampledAt,
      sampledAtMs: now,
      ...mergeFields,
      ...forceFields,
      ...(plateau ? { plateau: true } : {}),
    })

    const manifest = {
      version: 1,
      taskId: task.id,
      title: task.title,
      brief: task.brief,
      round: ade.round,
      owner: ade.owner,
      repoRoot: ade.repoRoot,
      repoKey: ade.repoKey,
      baseCommit: ade.baseCommit,
      headCommit,
      writeSet: [...ade.writeSet],
      acceptance: ade.acceptance,
      ...(ade.reviewers !== undefined ? { reviewers: [...ade.reviewers] } : {}),
      worktree: { ...ade.worktree },
      state: ade.state,
      osWriteIsolation: OS_WRITE_ISOLATION,
      ...(mergeProbe ? {
        baseDrift: mergeProbe.baseDrift,
        mergeClean: mergeProbe.mergeClean,
        mergeConflicts: mergeProbe.mergeConflicts,
        mergeGitVersion: mergeProbe.gitVersion,
      } : {}),
      ...(plateau ? { plateau: true } : {}),
      sampledAt,
      sampledAtMs: now,
      diff: diffTriples,
      files,
      audit: { ...ade.audit },
      evidence: evidenceIndex,
      rounds,
      verdict: { ...ade.verdict },
    }
    const manifestPath = join(dir, 'manifest.json')
    await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    await recordIntegrity(ade, dir, [
      'manifest.json',
      'change.diff',
      'evidence/claims.json',
      'evidence/commands.jsonl',
      ...(failureEntry ? ['evidence/failure-state.txt'] : []),
    ])
    return manifest
  }

  function taskAdeView(task) {
    const ade = task?.ade
    if (!ade) return undefined
    return {
      version: ade.version,
      round: ade.round,
      owner: ade.owner,
      baseCommit: ade.baseCommit,
      writeSet: [...(ade.writeSet ?? [])],
      acceptance: ade.acceptance,
      ...(Array.isArray(ade.reviewers) ? { reviewers: [...ade.reviewers] } : {}),
      worktree: {
        branch: ade.worktree?.branch,
        state: ade.worktree?.state,
        ...(ade.worktree?.archivedAt !== undefined ? { archivedAt: ade.worktree.archivedAt } : {}),
        ...(ade.worktree?.removedAt !== undefined ? { removedAt: ade.worktree.removedAt } : {}),
      },
      state: ade.state,
      ...(ade.diffSha256 !== undefined ? { diffSha256: ade.diffSha256 } : {}),
      ...(ade.plateau === true ? { plateau: true } : {}),
      ...(ade.mergeProbe ? {
        baseDrift: ade.mergeProbe.baseDrift,
        mergeClean: ade.mergeProbe.mergeClean,
        mergeConflicts: Array.isArray(ade.mergeProbe.mergeConflicts) ? [...ade.mergeProbe.mergeConflicts] : ade.mergeProbe.mergeConflicts,
      } : {}),
      ...(ade.audit ? { audit: { ...ade.audit } } : {}),
      verdict: ade.verdict ? { ...ade.verdict } : { status: 'pending' },
    }
  }

  function findAdeTask(taskId) {
    const found = rt.taskById?.(taskId)
    if (!found || !found.task?.ade) {
      throw adeError(`Unknown ADE task: ${taskId}`, 'bot/not-found', { httpStatus: 404 })
    }
    return found
  }

  function assertCanReadTask(bot, task, caller) {
    if (!caller || caller.kind === 'user') return
    const callerBotId = caller.botId
    if (!callerBotId) {
      throw adeError('Forbidden: caller identity missing.', 'bot/forbidden', { httpStatus: 403 })
    }
    if (bot.private === true) {
      if (callerBotId !== bot.id) {
        throw adeError(`Forbidden: task ${task.id} belongs to private Bot ${bot.name}.`, 'bot/forbidden', { httpStatus: 403 })
      }
      return
    }
    if (callerBotId === bot.id || rt.isMain(callerBotId)) return
    if (task.roomId !== undefined) {
      const room = rt.roomOf(task.roomId)
      if (room?.members?.includes(callerBotId)) return
    }
    if (Array.isArray(task.ade?.reviewers) && task.ade.reviewers.includes(callerBotId)) return
    throw adeError(`Forbidden: Bot ${callerBotId} cannot read ADE task ${task.id}.`, 'bot/forbidden', { httpStatus: 403 })
  }

  async function getTaskDetail({ taskId, artifact = 'summary', reviewFile, offset = 0, limit } = {}, caller = { kind: 'user' }) {
    const { bot, task } = findAdeTask(taskId)
    assertCanReadTask(bot, task, caller)
    const dir = task.ade.changesetDir
    const evidenceDir = join(dir, 'evidence')
    const manifestPath = join(dir, 'manifest.json')
    const diffPath = join(dir, 'change.diff')
    const claimsPath = join(evidenceDir, 'claims.json')
    const commandsPath = join(evidenceDir, 'commands.jsonl')
    const failurePath = join(evidenceDir, 'failure-state.txt')

    const readJson = async (p) => (await exists(p) ? JSON.parse(await readFile(p, 'utf8')) : null)
    const listReviewFiles = async () => {
      if (!await isDirectory(evidenceDir)) return []
      const names = await readdir(evidenceDir)
      return names.filter(name => REVIEW_FILE_RE.test(name)).sort()
    }

    switch (artifact) {
      case 'summary': {
        const manifest = await readJson(manifestPath)
        const claims = await readJson(claimsPath)
        let diffHead = ''
        if (await exists(diffPath)) {
          const buf = await readFile(diffPath)
          diffHead = buf.subarray(0, DIFF_HEAD_BYTES).toString('utf8')
        }
        let commandsTotal = 0
        if (await exists(commandsPath)) {
          const txt = await readFile(commandsPath, 'utf8')
          commandsTotal = txt.split('\n').filter(line => line.trim() !== '').length
        }
        const reviewFiles = await listReviewFiles()
        return { manifest, diffHead, claims, commandsTotal, reviewFiles }
      }
      case 'manifest': {
        if (!await exists(manifestPath)) throw adeError('manifest.json not found', 'bot/not-found', { httpStatus: 404 })
        const { buf, bytes, lf, sha256 } = await readTriples(manifestPath)
        return { manifest: JSON.parse(buf.toString('utf8')), bytes, lf, sha256 }
      }
      case 'diff': {
        if (!await exists(diffPath)) throw adeError('change.diff not found', 'bot/not-found', { httpStatus: 404 })
        const { buf, bytes, lf, sha256 } = await readTriples(diffPath)
        const start = Math.max(0, Math.min(bytes, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0))
        const maxLen = Math.max(1, Math.min(DIFF_PAGE_MAX_BYTES, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : DIFF_PAGE_MAX_BYTES))
        const end = Math.min(bytes, start + maxLen)
        return {
          text: buf.subarray(start, end).toString('utf8'),
          offset: start,
          limit: maxLen,
          totalBytes: bytes,
          lf,
          sha256,
          nextOffset: end < bytes ? end : null,
        }
      }
      case 'claims': {
        if (!await exists(claimsPath)) throw adeError('evidence/claims.json not found', 'bot/not-found', { httpStatus: 404 })
        const { buf, bytes, lf, sha256 } = await readTriples(claimsPath)
        return { claims: JSON.parse(buf.toString('utf8')), bytes, lf, sha256 }
      }
      case 'commands': {
        const start = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0)
        const maxRows = Math.max(1, Math.min(COMMANDS_MAX_LIMIT, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : COMMANDS_DEFAULT_LIMIT))
        if (!await exists(commandsPath)) {
          return { items: [], total: 0, offset: start, limit: maxRows, nextOffset: null }
        }
        const rawLines = (await readFile(commandsPath, 'utf8')).split('\n').filter(line => line.trim() !== '')
        const total = rawLines.length
        const items = []
        let usedBytes = 0
        let cursor = start
        while (cursor < total && items.length < maxRows) {
          const line = rawLines[cursor]
          const lineBytes = Buffer.byteLength(line, 'utf8')
          if (items.length > 0 && usedBytes + lineBytes > COMMANDS_MAX_BYTES) break
          try { items.push(JSON.parse(line)) } catch { items.push({ raw: line }) }
          usedBytes += lineBytes
          cursor += 1
        }
        return {
          items,
          total,
          offset: start,
          limit: maxRows,
          nextOffset: cursor < total ? cursor : null,
        }
      }
      case 'failure-state': {
        if (!await exists(failurePath)) return { text: null }
        const { buf, bytes, lf, sha256 } = await readTriples(failurePath)
        return { text: buf.toString('utf8'), bytes, lf, sha256 }
      }
      case 'review': {
        const files = await listReviewFiles()
        if (!reviewFile) {
          const reviews = []
          for (const file of files) {
            reviews.push({ file, data: await readJson(join(evidenceDir, file)) })
          }
          return { reviewFiles: files, reviews }
        }
        if (!REVIEW_FILE_RE.test(String(reviewFile))) {
          throw adeError(`Invalid review file name: ${reviewFile}`, 'bot/invalid', { httpStatus: 400 })
        }
        const target = join(evidenceDir, reviewFile)
        if (!await exists(target)) throw adeError(`Review snapshot not found: ${reviewFile}`, 'bot/not-found', { httpStatus: 404 })
        const { buf, bytes, lf, sha256 } = await readTriples(target)
        return { file: reviewFile, review: JSON.parse(buf.toString('utf8')), bytes, lf, sha256 }
      }
      default:
        throw adeError(`Unknown ADE artifact: ${artifact}`, 'bot/invalid', { httpStatus: 400 })
    }
  }

  function assertReviewPermission(bot, task, reviewer) {
    const ade = task.ade
    if (reviewer.channel === 'ui') {
      if (reviewer.id !== 'user') {
        throw adeError('ade-task-review only accepts host user submissions.', 'bot/forbidden', { httpStatus: 403 })
      }
      return
    }
    if (reviewer.id === ade.owner.botId) {
      throw adeError(`ADE_SELF_REVIEW_DENIED: owner ${ade.owner.name} (${ade.owner.botId}) cannot review own task ${task.id}.`, 'bot/ade-self-review-denied', { httpStatus: 403 })
    }
    if (Array.isArray(ade.reviewers) && ade.reviewers.length > 0) {
      if (!ade.reviewers.includes(reviewer.id)) {
        throw adeError(`Forbidden: Bot ${reviewer.id} is not in task ${task.id} reviewers allowlist.`, 'bot/forbidden', { httpStatus: 403 })
      }
      return
    }
    if (bot.private === true && !rt.isMain(reviewer.id)) {
      throw adeError(`Forbidden: private Bot task ${task.id} cannot be reviewed by ${reviewer.id}.`, 'bot/forbidden', { httpStatus: 403 })
    }
    const callerBot = rt.botOf(reviewer.id)
    if (!callerBot) {
      throw adeError(`Forbidden: unknown reviewer Bot ${reviewer.id}.`, 'bot/forbidden', { httpStatus: 403 })
    }
    const room = task.roomId !== undefined ? rt.roomOf(task.roomId) : undefined
    const isEligible = rt.isMain(callerBot.id)
      || (room !== undefined && rt.isAdminOf(room, callerBot.id))
      || REVIEWER_HINT_RE.test(`${callerBot.name ?? ''} ${callerBot.role ?? ''}`)
    if (!isEligible) {
      throw adeError(`Forbidden: Bot "${callerBot.name}" (${callerBot.id}) lacks independent reviewer eligibility for task ${task.id}.`, 'bot/forbidden', { httpStatus: 403 })
    }
  }

  async function reviewTask({ taskId, verdict, round, diffSha256, note, reviewer }) {
    const { bot, task } = findAdeTask(taskId)
    const ade = task.ade
    if (verdict !== 'pass' && verdict !== 'rework') {
      throw adeError('ADE review verdict must be "pass" or "rework".', 'bot/invalid', { httpStatus: 400 })
    }
    const cleanNote = String(note ?? '').trim()
    if (verdict === 'rework' && cleanNote === '') {
      throw adeError('ADE rework verdict requires a non-empty note.', 'bot/invalid', { httpStatus: 400 })
    }
    assertReviewPermission(bot, task, reviewer)

    if (ade.state !== 'ready_for_review') {
      throw adeError(
        `ADE_STALE_REVIEW: task ${task.id} is in state "${ade.state}", only "ready_for_review" may be reviewed.`,
        'bot/ade-stale-review',
        { httpStatus: 409 },
      )
    }

    const dir = ade.changesetDir
    const manifestPath = join(dir, 'manifest.json')
    const manifest = await readExistingManifest(dir)
    if (!manifest || !manifest.diff?.sha256) {
      throw adeError(`ADE_STALE_REVIEW: manifest.json or diff sha256 missing for task ${task.id}.`, 'bot/ade-stale-review', { httpStatus: 409 })
    }

    const expectedRound = ade.round
    const expectedSha = manifest.diff.sha256
    if (Number(round) !== expectedRound || String(diffSha256 ?? '') !== expectedSha || String(diffSha256 ?? '') !== ade.diffSha256) {
      throw adeError(
        `ADE_STALE_REVIEW: review binding mismatch for task ${task.id} (expected round=${expectedRound}, diffSha256=${expectedSha}; got round=${round}, diffSha256=${diffSha256}).`,
        'bot/ade-stale-review',
        {
          httpStatus: 409,
          details: { expectedRound, expectedDiffSha256: expectedSha, gotRound: round, gotDiffSha256: diffSha256 },
        },
      )
    }

    const at = Date.now()
    const sampledAt = new Date(at).toISOString()
    const reviewFile = `review-r${expectedRound}-${at}.json`
    const reviewRel = `evidence/${reviewFile}`
    const reviewPath = join(dir, reviewRel)
    const reviewRecord = {
      taskId: task.id,
      round: expectedRound,
      diffSha256: expectedSha,
      headCommit: manifest.headCommit,
      reviewerId: reviewer.id,
      reviewerName: reviewer.name,
      reviewChannel: reviewer.channel,
      verdict,
      note: cleanNote,
      at,
      sampledAt,
    }
    await writeAtomic(reviewPath, `${JSON.stringify(reviewRecord, null, 2)}\n`)
    const revTriples = await readTriples(reviewPath)

    ade.verdict = {
      status: verdict,
      round: expectedRound,
      diffSha256: expectedSha,
      reviewerId: reviewer.id,
      reviewerName: reviewer.name,
      reviewChannel: reviewer.channel,
      ...(cleanNote !== '' ? { note: cleanNote } : {}),
      at,
    }
    ade.state = verdict === 'pass' ? 'accepted' : 'rework'
    task.updatedAt = at

    manifest.state = ade.state
    manifest.verdict = { ...ade.verdict }
    manifest.evidence = [
      ...(Array.isArray(manifest.evidence) ? manifest.evidence : []),
      { path: reviewRel, bytes: revTriples.bytes, lf: revTriples.lf, sha256: revTriples.sha256, sampledAt },
    ]
    await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    await recordIntegrity(ade, dir, ['manifest.json', reviewRel])
    await rt.save()
    return { taskId: task.id, state: ade.state, verdict: ade.verdict, reviewFile: reviewRel }
  }

  async function stampRoundForce(ade) {
    const force = ade.roundForce
    if (!force) return
    const manifest = await readExistingManifest(ade.changesetDir)
    if (!manifest) return
    const rounds = Array.isArray(manifest.rounds) ? manifest.rounds.filter(r => r?.round !== force.round) : []
    rounds.push({
      round: force.round,
      forcedBy: force.forcedBy,
      forcedAt: force.forcedAt,
      reason: force.reason,
    })
    manifest.rounds = rounds
    await writeAtomic(join(ade.changesetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    await recordIntegrity(ade, ade.changesetDir, ['manifest.json'])
  }

  async function reworkTask({ caller, taskId, brief, force = false, reason } = {}) {
    const { bot, task } = findAdeTask(taskId)
    const ade = task.ade
    const reworkBrief = String(brief ?? '').trim()
    if (reworkBrief === '') {
      throw adeError('ade_rework requires a non-empty brief.', 'bot/invalid', { httpStatus: 400 })
    }
    if (caller?.kind === 'bot') {
      if (force === true) {
        throw adeError(
          'ADE_ROUND_LIMIT: Bot force is not accepted; only the host user may force.',
          'bot/forbidden',
          { httpStatus: 403, exitCode: 43 },
        )
      }
      const callerBotId = caller.botId
      const room = task.roomId !== undefined ? rt.roomOf(task.roomId) : undefined
      const allowed = callerBotId === ade.owner.botId || rt.isMain(callerBotId) || (room !== undefined && rt.isAdminOf(room, callerBotId))
      if (!allowed) {
        throw adeError(`Forbidden: Bot ${callerBotId} cannot trigger rework on task ${task.id}.`, 'bot/forbidden', { httpStatus: 403 })
      }
    } else if (caller?.kind !== 'user') {
      throw adeError('ADE rework caller is missing.', 'bot/forbidden', { httpStatus: 403 })
    }
    if (ade.state !== 'rework') {
      throw adeError(`Task ${task.id} is in state "${ade.state}"; only "rework" tasks can be reworked.`, 'bot/ade-stale-review', { httpStatus: 409 })
    }
    if (ade.worktree.state !== 'active' || !await isDirectory(ade.worktree.path)) {
      throw adeError(`Task ${task.id} worktree is no longer active on disk.`, 'bot/invalid', { httpStatus: 400 })
    }
    const nextRound = ade.round + 1
    let roundForce = null
    if (nextRound > MAX_ROUNDS) {
      if (force !== true) {
        throw adeError(
          `ADE_ROUND_LIMIT: max ${MAX_ROUNDS} rounds reached (round=${nextRound}); host user force required.`,
          'bot/ade-round-limit',
          { httpStatus: 409, exitCode: 50 },
        )
      }
      const reasonText = String(reason ?? '').trim()
      if (reasonText === '') {
        throw adeError('ADE force requires a non-empty reason.', 'bot/invalid', { httpStatus: 400 })
      }
      roundForce = {
        round: nextRound,
        forcedBy: 'user',
        forcedAt: new Date().toISOString(),
        reason: reasonText,
      }
    }

    // Stage A (async read-only): re-capture main repo baseline snapshot.
    const freshBaseline = await captureRepoSnapshot(ade.repoRoot)
    const prevRound = ade.round

    // Stage B (SYNCHRONOUS single tick — ZERO await): re-reserve writeSet lock.
    tryReserveWriteSet(task.id, ade.repoKey, ade.writeSet, ade.owner)

    // Stage C (async activate): archive previous round, increment round, reactivate & deliver.
    const prevStatus = task.status
    const prevEndedAt = task.endedAt
    const prevVerdict = { ...ade.verdict }
    const prevBaseline = ade._repoBaseline
    const prevForce = ade.roundForce
    let manifestBeforeForce = null
    try {
      await archiveRoundSnapshot(ade, prevRound)
      const now = Date.now()
      ade.round = prevRound + 1
      ade.state = 'running'
      ade.verdict = { status: 'pending' }
      ade._repoBaseline = freshBaseline
      if (roundForce) ade.roundForce = roundForce
      else delete ade.roundForce
      task.status = 'running'
      task.updatedAt = now
      delete task.endedAt
      delete task.error
      rt.pastOwners.delete(task.sessionId)
      rt.taskOwners.set(task.sessionId, { botId: bot.id, taskId: task.id, ...(task.roomId !== undefined ? { roomId: task.roomId } : {}) })
      await rt.save()
      activateWriteSet(task.id)
      if (roundForce) {
        manifestBeforeForce = await readFile(join(ade.changesetDir, 'manifest.json'), 'utf8')
        await stampRoundForce(ade)
      }

      const prompt = `[ADE Rework Round ${ade.round}]\n${reworkBrief}\n\nWorking directory: ${ade.worktree.path}\nADE writeSet: [${ade.writeSet.join(', ')}]\nADE acceptance: ${ade.acceptance}`
      await rt.deliver({
        toId: bot.id,
        sessionId: task.sessionId,
        text: prompt,
        role: 'task-followup',
        note: `rework R${ade.round} "${task.title}" (${task.id})`,
        taskId: task.id,
        recordExchange: false,
      })
      return { taskId: task.id, round: ade.round, state: ade.state }
    } catch (error) {
      ade.round = prevRound
      ade.state = 'rework'
      ade.verdict = prevVerdict
      ade._repoBaseline = prevBaseline
      if (prevForce === undefined) delete ade.roundForce
      else ade.roundForce = prevForce
      task.status = prevStatus
      if (prevEndedAt !== undefined) task.endedAt = prevEndedAt
      if (manifestBeforeForce !== null) {
        await writeAtomic(join(ade.changesetDir, 'manifest.json'), manifestBeforeForce).catch(() => {})
      }
      releaseWriteSet(task.id)
      await rt.save().catch(() => {})
      throw error
    }
  }

  async function removeWorktree(taskId) {
    const { task } = findAdeTask(taskId)
    const ade = task.ade
    if (ade.state === 'rework') {
      throw adeError(`Refusing to remove worktree for task ${task.id} while in "rework" state.`, 'bot/forbidden', { httpStatus: 403 })
    }
    if (ade.state !== 'accepted') {
      throw adeError(`Worktree removal requires "accepted" state (current: "${ade.state}").`, 'bot/ade-stale-review', { httpStatus: 409 })
    }
    const dir = ade.changesetDir
    const manifestPath = join(dir, 'manifest.json')
    const diffPath = join(dir, 'change.diff')
    // Hard check 1: manifest.json and change.diff exist on disk.
    if (!await exists(manifestPath) || !await exists(diffPath)) {
      throw adeError(`Refusing worktree removal for ${task.id}: manifest.json or change.diff missing on disk.`, 'bot/ade-stale-review', { httpStatus: 409 })
    }
    const manifest = await readExistingManifest(dir)
    // Hard check 2: freshly compute sha256(change.diff) === manifest.diff.sha256.
    const { sha256: liveDiffSha } = await readTriples(diffPath)
    if (!manifest?.diff?.sha256 || liveDiffSha !== manifest.diff.sha256) {
      throw adeError(`Refusing worktree removal for ${task.id}: change.diff sha256 mismatch.`, 'bot/ade-stale-review', { httpStatus: 409 })
    }
    // Hard check 3: verdict.status === 'pass' && round + diffSha256 binding match.
    if (
      ade.verdict?.status !== 'pass'
      || ade.verdict.round !== ade.round
      || ade.verdict.diffSha256 !== manifest.diff.sha256
    ) {
      throw adeError(`Refusing worktree removal for ${task.id}: PASS verdict round/diffSha256 binding check failed.`, 'bot/ade-stale-review', { httpStatus: 409 })
    }

    const wtPath = ade.worktree.path
    if (await exists(wtPath)) {
      await gitExec(ade.repoRoot, ['worktree', 'remove', '--force', wtPath])
    } else {
      await gitExec(ade.repoRoot, ['worktree', 'prune']).catch(() => {})
    }
    await gitExec(ade.repoRoot, ['branch', '-D', ade.worktree.branch]).catch(() => {})

    const removedAt = Date.now()
    ade.worktree.state = 'removed'
    ade.worktree.removedAt = removedAt
    task.updatedAt = removedAt

    manifest.worktree = { ...ade.worktree }
    await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    await recordIntegrity(ade, dir, ['manifest.json'])
    await rt.save()
    return { taskId: task.id, worktree: { ...ade.worktree }, diffSha256: liveDiffSha }
  }

  async function archiveWorktree(taskId) {
    const { task } = findAdeTask(taskId)
    const ade = task.ade
    if (ade.state === 'rework') {
      throw adeError(`Refusing to archive/remove worktree for task ${task.id} while in "rework" state.`, 'bot/forbidden', { httpStatus: 403 })
    }
    if (!['failed', 'stopped', 'interrupted'].includes(ade.state)) {
      throw adeError(`Worktree archival is only allowed for failed/stopped/interrupted tasks (current: "${ade.state}").`, 'bot/invalid', { httpStatus: 400 })
    }
    const dir = ade.changesetDir
    const wtPath = ade.worktree.path
    const archiveDir = join(dir, 'archive')
    await mkdir(archiveDir, { recursive: true })
    const backedUp = []
    if (await isDirectory(wtPath)) {
      const untrackedBuf = await gitBuffer(wtPath, ['ls-files', '--others', '--exclude-standard', '-z']).catch(() => Buffer.alloc(0))
      const untracked = untrackedBuf.toString('utf8').split('\0').filter(Boolean)
      for (const rel of untracked) {
        const src = join(wtPath, rel)
        const dst = join(archiveDir, 'untracked', rel)
        if (await exists(src)) {
          await mkdir(dirname(dst), { recursive: true })
          await copyFile(src, dst)
          backedUp.push(rel)
        }
      }
      await gitExec(ade.repoRoot, ['worktree', 'remove', '--force', wtPath])
    } else {
      await gitExec(ade.repoRoot, ['worktree', 'prune']).catch(() => {})
    }

    const archivedAt = Date.now()
    ade.worktree.state = 'archived'
    ade.worktree.archivedAt = archivedAt
    task.updatedAt = archivedAt

    const manifestPath = join(dir, 'manifest.json')
    const manifest = await readExistingManifest(dir)
    if (manifest) {
      manifest.worktree = { ...ade.worktree }
      manifest.archivedUntracked = backedUp
      await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      await recordIntegrity(ade, dir, ['manifest.json'])
    }
    await rt.save()
    return { taskId: task.id, worktree: { ...ade.worktree }, archivedUntracked: backedUp }
  }

  // Reconcile ADE locks & physical worktrees on host restart (Section 3.3 & 4.2 Stage D).
  async function reconcileAfterRestart() {
    let dirty = false
    for (const bot of Object.values(state.bots)) {
      for (const task of bot?.tasks ?? []) {
        const ade = task?.ade
        if (!ade) continue
        if (ade.worktree?.state === 'active' && !await isDirectory(ade.worktree.path)) {
          ade.worktree.state = 'removed'
          rt.warn('yuyu-bot: ADE worktree missing on disk after restart for task %s (%s); marked removed', task.id, ade.worktree.path)
          dirty = true
        }
        if (isActiveTask(task)) {
          if (!activeLocks.has(task.id)) {
            activeLocks.set(task.id, {
              taskId: task.id,
              repoKey: ade.repoKey,
              writeSet: [...ade.writeSet],
              ownerBotId: ade.owner.botId,
              ownerName: ade.owner.name,
              phase: 'active',
            })
          }
        } else {
          activeLocks.delete(task.id)
        }
      }
    }
    if (dirty) await rt.save().catch(() => {})
  }

  // Layer 2: Resolve caller Bot & active ADE task along parentSession chain (covers subagents).
  async function resolveCallerContext(exec) {
    let callerBotId
    let callerTask
    const inspectSid = (sid) => {
      if (!sid) return
      if (callerBotId === undefined) callerBotId = rt.selfOf(sid)
      if (callerTask === undefined) {
        const owned = rt.taskOwners?.get(sid)
        if (owned) {
          const bot = rt.botOf(owned.botId)
          const task = (bot?.tasks ?? []).find(t => t?.id === owned.taskId)
          if (bot && task) callerTask = { bot, task }
        } else {
          const bySess = rt.taskBySession?.(sid)
          if (bySess?.task) callerTask = bySess
        }
      }
    }
    inspectSid(exec.agent?.id)
    inspectSid(exec.agent?.session?.id)
    let parent = exec.agent?.session?.header?.parentSession
    const seen = new Set([exec.agent?.id, exec.agent?.session?.id].filter(Boolean))
    while (parent !== undefined && !seen.has(parent) && (callerBotId === undefined || callerTask === undefined)) {
      seen.add(parent)
      inspectSid(parent)
      const agent = await rt.resolveAgent(parent).catch(() => undefined)
      parent = agent?.session?.header?.parentSession
    }
    return { callerBotId, callerTask }
  }

  // Layer 2 hook: global ~/.dsh/ade read-only + ADE task WRITE_TOOLS & SHELL_TOOLS guards.
  ctx.on('tools/execute', async (exec, next) => {
    const toolName = exec.tool?.name
    if (!WRITE_TOOLS.has(toolName) && !SHELL_TOOLS.has(toolName)) return next()

    const { callerBotId, callerTask } = await resolveCallerContext(exec)
    if (callerBotId === undefined && callerTask === undefined) return next()

    const args = exec.args ?? {}
    const adeSpellings = await spellings(adeRootDir())
    const sessionCwd = rt.sessionFolder?.(exec.agent?.session) ?? callerTask?.task?.workDir ?? process.cwd()

    // 1) Global read-only protection of ~/.dsh/ade for ANY Bot (WRITE_TOOLS and SHELL_TOOLS).
    if (WRITE_TOOLS.has(toolName)) {
      const pathField = FILE_TOOLS[toolName]
      const rawTarget = typeof args[pathField] === 'string' ? args[pathField].trim() : ''
      if (rawTarget !== '') {
        const resolvedTarget = isAbsolute(rawTarget) ? rawTarget : resolve(sessionCwd, rawTarget)
        const targetSpellings = await spellings(resolvedTarget)
        if (targetSpellings.some(t => adeSpellings.some(root => within(t, root)))) {
          throw adeError(
            `ADE_EVIDENCE_READONLY: path "${rawTarget}" is under Host-only ADE evidence root.`,
            'bot/ade-evidence-readonly',
            { httpStatus: 403, exitCode: 43 },
          )
        }
      }
    }

    if (SHELL_TOOLS.has(toolName)) {
      const allStrings = collectStrings(args)
      const explicitDir = typeof args.workdir === 'string' ? args.workdir : (typeof args.cwd === 'string' ? args.cwd : undefined)
      const shellCwd = explicitDir ? (isAbsolute(explicitDir) ? explicitDir : resolve(sessionCwd, explicitDir)) : sessionCwd
      if (explicitDir) {
        const dirSpellings = await spellings(shellCwd)
        if (dirSpellings.some(d => adeSpellings.some(root => within(d, root)))) {
          throw adeError(
            `ADE_EVIDENCE_READONLY: path "${explicitDir}" is under Host-only ADE evidence root.`,
            'bot/ade-evidence-readonly',
            { httpStatus: 403, exitCode: 43 },
          )
        }
      }
      for (const str of allStrings) {
        const foldedStr = fold(str)
        if (adeSpellings.some(root => foldedStr.includes(root)) || foldedStr.includes('/.dsh/ade') || foldedStr.includes('\\.dsh\\ade')) {
          throw adeError(
            `ADE_EVIDENCE_READONLY: path "${adeRootDir()}" is under Host-only ADE evidence root.`,
            'bot/ade-evidence-readonly',
            { httpStatus: 403, exitCode: 43 },
          )
        }
      }
    }

    // 2) ADE task & subagent write-set enforcement.
    const ade = callerTask?.task?.ade
    if (ade !== undefined && isActiveTask(callerTask.task)) {
      const task = callerTask.task
      const realWt = await realOf(ade.worktree.path)
      const wtFold = fold(realWt)

      if (WRITE_TOOLS.has(toolName)) {
        const pathField = FILE_TOOLS[toolName]
        const rawTarget = typeof args[pathField] === 'string' ? args[pathField].trim() : ''
        if (rawTarget !== '') {
          const resolvedTarget = isAbsolute(rawTarget) ? rawTarget : resolve(sessionCwd, rawTarget)
          const realTarget = await realOf(resolvedTarget)
          if (!within(fold(realTarget), wtFold)) {
            throw adeError(
              `ADE_WRITESET_DENIED: path "${rawTarget}" is outside task ${task.id} writeSet [${ade.writeSet.join(', ')}].`,
              'bot/ade-writeset-denied',
              { httpStatus: 403, exitCode: 43 },
            )
          }
          const relPosix = relative(realWt, realTarget).replace(/\\/g, '/')
          if (!matchesWriteSet(relPosix, ade.writeSet)) {
            throw adeError(
              `ADE_WRITESET_DENIED: path "${relPosix}" is outside task ${task.id} writeSet [${ade.writeSet.join(', ')}].`,
              'bot/ade-writeset-denied',
              { httpStatus: 403, exitCode: 43 },
            )
          }
        }
      }

      if (SHELL_TOOLS.has(toolName)) {
        const realRepo = await realOf(ade.repoRoot)
        const realRepoKey = await realOf(ade.repoKey)
        const repoFold = fold(realRepo)
        const repoKeyFold = fold(realRepoKey)

        // Collect other active ADE tasks' worktree paths.
        const otherWorktrees = []
        for (const otherBot of Object.values(state.bots)) {
          for (const otherTask of otherBot?.tasks ?? []) {
            if (!otherTask?.ade || otherTask.id === task.id || !isActiveTask(otherTask)) continue
            if (otherTask.ade.worktree?.path) {
              otherWorktrees.push(fold(await realOf(otherTask.ade.worktree.path)))
            }
          }
        }

        const explicitDir = typeof args.workdir === 'string' ? args.workdir : (typeof args.cwd === 'string' ? args.cwd : undefined)
        const shellCwd = explicitDir ? (isAbsolute(explicitDir) ? explicitDir : resolve(sessionCwd, explicitDir)) : sessionCwd
        const candidates = explicitDir ? [explicitDir] : []
        for (const str of collectStrings(args)) {
          for (const tok of tokenizeCommand(str)) {
            if (isLikelyPathToken(tok)) candidates.push(tok)
          }
        }
        for (const token of candidates) {
          const resolvedTok = isAbsolute(token) ? token : resolve(shellCwd, token)
          const realTok = await realOf(resolvedTok)
          const tokFold = fold(realTok)
          if (adeSpellings.some(root => within(tokFold, root))) {
            throw adeError(
              `ADE_EVIDENCE_READONLY: path "${token}" is under Host-only ADE evidence root.`,
              'bot/ade-evidence-readonly',
              { httpStatus: 403, exitCode: 43 },
            )
          }
          if (otherWorktrees.some(otherWt => within(tokFold, otherWt))) {
            throw adeError(
              `ADE_WRITESET_DENIED: path "${token}" is outside task ${task.id} writeSet [${ade.writeSet.join(', ')}].`,
              'bot/ade-writeset-denied',
              { httpStatus: 403, exitCode: 43 },
            )
          }
          // Block explicit references to main repoRoot working files, while allowing this task's worktree
          // and <repoKey> git metadata (so linked worktree git add/commit work normally).
          if (within(tokFold, repoFold) && !within(tokFold, wtFold) && !within(tokFold, repoKeyFold)) {
            throw adeError(
              `ADE_WRITESET_DENIED: path "${token}" is outside task ${task.id} writeSet [${ade.writeSet.join(', ')}].`,
              'bot/ade-writeset-denied',
              { httpStatus: 403, exitCode: 43 },
            )
          }
        }
      }
    }

    return next()
  })

  // Team tools: ade_review, ade_rework, ade_task_detail.
  rt.teamTools.push(defineTool({
    name: 'ade_review',
    description: 'Submit an independent review verdict ("pass" or "rework") for an ADE task in ready_for_review state, bound strictly to its current round and change.diff sha256.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'ADE task id (e.g. k_a1b2c3)' },
      verdict: { type: 'string', required: true, enum: ['pass', 'rework'], description: 'Review verdict: "pass" or "rework"' },
      round: { type: 'number', required: true, description: 'Current delivery round number to bind the verdict to' },
      diffSha256: { type: 'string', required: true, description: 'Full 64-hex SHA-256 of change.diff to bind the verdict to' },
      note: { type: 'string', description: 'Review note (required when verdict is "rework")' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const { callerBotId } = await resolveCallerContext(exec)
      const callerBot = callerBotId === undefined ? undefined : rt.botOf(callerBotId)
      if (!callerBot) {
        throw adeError('Only a team Bot may call ade_review.', 'bot/forbidden', { httpStatus: 403 })
      }
      const res = await reviewTask({
        taskId: String(args.taskId ?? '').trim(),
        verdict: args.verdict,
        round: args.round,
        diffSha256: args.diffSha256,
        note: args.note,
        reviewer: { id: callerBot.id, name: callerBot.name, channel: 'tool' },
      })
      return JSON.stringify(res)
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'ade_rework',
    description: 'Re-activate an ADE task currently in "rework" state on its existing worktree, atomically re-reserving its writeSet and incrementing its delivery round. Round 4 and later is rejected unless the host user forces it. A Bot cannot pass force.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'ADE task id in rework state' },
      brief: { type: 'string', required: true, description: 'Rework instructions describing what to fix for the new round' },
      force: { type: 'boolean', description: 'Host-user only. A Bot passing true is rejected.' },
      reason: { type: 'string', description: 'Required with force. Ignored for a Bot caller.' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const { callerBotId } = await resolveCallerContext(exec)
      const res = await reworkTask({
        caller: { kind: 'bot', botId: callerBotId },
        taskId: String(args.taskId ?? '').trim(),
        brief: args.brief,
        force: args.force === true,
        reason: args.reason,
      })
      return JSON.stringify(res)
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'ade_task_detail',
    description: 'Read-only access to an ADE task changeset and evidence (summary, manifest, diff, claims, commands, failure-state, review) subject to team and private-Bot visibility rules.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'ADE task id' },
      artifact: { type: 'string', enum: ['summary', 'manifest', 'diff', 'claims', 'commands', 'failure-state', 'review'], description: 'Artifact to read (default: summary)' },
      reviewFile: { type: 'string', description: 'Specific review snapshot filename when artifact is "review"' },
      offset: { type: 'number', description: 'Pagination offset (bytes for diff, line index for commands)' },
      limit: { type: 'number', description: 'Pagination limit' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const { callerBotId } = await resolveCallerContext(exec)
      const res = await getTaskDetail(
        {
          taskId: String(args.taskId ?? '').trim(),
          artifact: args.artifact ?? 'summary',
          reviewFile: args.reviewFile,
          offset: args.offset,
          limit: args.limit,
        },
        { kind: 'bot', botId: callerBotId },
      )
      return JSON.stringify(res)
    },
  }))

  rt.ade = {
    OS_WRITE_ISOLATION,
    activeLocks,
    hasActiveLock,
    normalizeWriteSet,
    intersectsWriteSet,
    matchesWriteSet,
    resolveRepoIdentity,
    captureRepoSnapshot,
    prepareTask,
    tryReserveWriteSet,
    activateWriteSet,
    releaseWriteSet,
    createWorktree,
    cleanupPartialWorktree,
    buildTaskAdeMeta,
    initChangeset,
    finalizeChangeset,
    reviewTask,
    reworkTask,
    removeWorktree,
    archiveWorktree,
    getTaskDetail,
    taskAdeView,
    reconcileAfterRestart,
  }
}
