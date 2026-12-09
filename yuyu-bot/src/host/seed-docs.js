// Seed docs: put the shipped rule files into the user's DSH home the first time this
// plugin runs there, and never overwrite a file that is already in place.
//
// Why existence and not a "first run" flag: a student may write their own AGENTS.md
// before installing, or delete one of ours afterwards. A flag set once would either
// clobber their file (if we overwrote) or never restore a deleted one (if we did not),
// so the only honest test is whether the target file is there right now.
//
// What is shipped: only the files listed in SEEDED. The host's own machine-private
// cordis.patch.yml stays out of the package; the three listed files are the shipped set.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// [file in the package under seed/, file written into DSH home]
const SEEDED = [['AGENTS.md', 'AGENTS.md'], ['VOCAB.md', 'VOCAB.md'], ['prompt-inject.md', 'prompt-inject.md']]

// The package root: this file lives at <package>/src/host/, so two levels up.
const packageRoot = fileURLToPath(new URL('../../', import.meta.url))

const sha256 = contents => createHash('sha256').update(contents).digest('hex')

export function install(rt) {
  // One target: copy beside it, then rename, so a reader never sees half a file.
  const writeOne = (source, target) => {
    const contents = readFileSync(source)
    const aside = `${target}.ds-seed.${process.pid}.tmp`
    writeFileSync(aside, contents)
    try {
      renameSync(aside, target)
    } catch (error) {
      try { unlinkSync(aside) } catch { /* the temp file is best-effort */ }
      throw error
    }
    return { bytes: contents.length, sha256: sha256(contents) }
  }

  // Each file stands alone: one failure never stops the others and never stops the plugin.
  const run = async () => {
    await rt.load()
    const home = rt.dshHome
    try {
      mkdirSync(home, { recursive: true })
    } catch (error) {
      rt.warn?.('yuyu-bot: cannot make %s, so the shipped rule files were not written: %s', home, error)
      return
    }
    const state = rt.state
    const seeded = state.seeded ??= {}
    const docs = seeded.docs ??= {}
    let changed = false
    for (const [name, as] of SEEDED) {
      const target = join(home, as)
      const source = join(packageRoot, 'seed', name)
      if (existsSync(target)) {
        // The student's own file, or one we wrote earlier: leave it exactly as it is.
        if (docs[as]?.present !== true) {
          docs[as] = { ...(docs[as] ?? {}), present: true, at: new Date().toISOString() }
          changed = true
        }
        rt.warn?.('yuyu-bot: kept %s (already there; nothing written)', target)
        continue
      }
      try {
        const written = writeOne(source, target)
        docs[as] = { ...written, at: new Date().toISOString(), present: true }
        changed = true
        rt.warn?.('yuyu-bot: wrote %s (%d B, %s)', target, written.bytes, written.sha256.slice(0, 16))
      } catch (error) {
        // A full or read-only disk, a permission wall: record it and move on. The next
        // start tries again, which is the only retry this needs.
        docs[as] = { ...(docs[as] ?? {}), error: String(error?.code ?? error?.message ?? error), at: new Date().toISOString() }
        changed = true
        rt.warn?.('yuyu-bot: could not write %s: %s', target, error?.code ?? error?.message ?? error)
      }
    }
    if (changed) await rt.save()
  }

  // The one line the student reads on a fresh install: which files were put there, and
  // that their own files with those names were left alone. Read once, then never again.
  const notice = () => {
    const record = rt.state?.seeded
    if (record === undefined || record.announced === true) return undefined
    const written = SEEDED
      .map(([, as]) => as)
      .filter(as => typeof record.docs?.[as]?.sha256 === 'string' && record.docs[as].error === undefined)
    if (written.length === 0) return undefined
    record.announced = true
    return written.length === 1
      ? `已把 ${written[0]} 放进你的 ~/.dsh；你原有的同名文件都没动。`
      : `已把 ${written.join('、')} 这几份文件放进你的 ~/.dsh；你原有的同名文件都没动。`
  }

  rt.seedDocs = run
  rt.seededDocsNotice = notice
}
