// Family image slots: the one source both halves read. Pure data and pure functions only —
// no browser API (window/document) and no Node API (fs/path) — because the host imports it
// from the runtime package while the browser bundle compiles it in.
export const FAMILY_SLOT_NAMES = ['supervisor', 'research', 'reviewer', 'recorder', 'channel', 'coder',
  'data', 'design', 'store-ops', 'tool-connector', 'video', 'generic',
  'ops', 'qa', 'finance', 'market', 'security', 'writing', 'search', 'ai']

export const isFamilySlot = value => typeof value === 'string' && FAMILY_SLOT_NAMES.includes(value)

// The old per-Session table, read once by the one-time migration and never at runtime.
// Shipped empty on purpose: a real Session id must never travel with the package. A machine
// that still wants the historical mapping supplies it locally through state.legacyFamilySlots.
export const FAMILY_BOT_SLOTS = {}

// A Bot's own words about its job pick its image: most specific match first.
export const ROLE_SLOTS = [
  [/主管|协调|chief|supervisor|lead/i, 'supervisor'],
  [/审计|复核|审核|review/i, 'reviewer'],  // 2026-11-18 补「审核」
  [/研究|调研|research/i, 'research'],
  [/开发|工程|执行|编码|coder|engineer/i, 'coder'],  // 2026-11-18 22:5x 补 '编码'（鱼鱼批准）
  [/数据|data/i, 'data'],
  [/设计|design/i, 'design'],
  [/渠道|联络|channel|liaison/i, 'channel'],
  [/记录|recorder/i, 'recorder'],
  [/视频|video/i, 'video'],
  [/运营|店铺|store/i, 'store-ops'],
  [/连接|工具|接入|tool|connector/i, 'tool-connector'],  // 2026-11-18 补「接入」
]

export function roleSlotFor(role) {
  const text = String(role ?? '')
  for (const [pattern, slot] of ROLE_SLOTS) if (pattern.test(text)) return slot
  return undefined
}
