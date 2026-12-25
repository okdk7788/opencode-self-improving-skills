/**
 * Shared, SDK-independent loop logic for the V1 and V2 adapters.
 *
 * This module deliberately does NOT import either OpenCode SDK, so the V2
 * adapter can load it without pulling in `@opencode-ai/plugin`.
 */

import * as path from "path"
import * as os from "os"
import { createRequire } from "node:module"
import type { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import * as fs from "fs"
import {
  BUNDLED_SKILLS,
  SisBlockError,
  PROVENANCE_KEY,
  isSkillPath,
  skillNameFromPath,
  parsePatchTargets,
  validateSkillText,
  hasProvenanceMarker,
  checkSkillChange,
  inventoryChanged,
  type GateResult,
  saveCandidate,
  rollbackSkill,
  applyBump,
  idleDays,
  curatorCandidates,
  archivedNames,
  reconcileUsage,
  resetSegment,
  pickNudgeTarget,
  buildNudgeText,
  isBenignExit,
  sha8,
  DESC_CAP_NEW as CORE_DESC_CAP_NEW,
  BODY_CAP_NEW as CORE_BODY_CAP_NEW,
  type UsageRecord,
  type SessionState,
  type NudgeConfig,
} from "./core.ts"
import { factsFromText, learnedCount, relevantToText, type SkillFacts } from "./similarity.ts"

export const DESC_CAP_NEW = CORE_DESC_CAP_NEW
export const BODY_CAP_NEW = CORE_BODY_CAP_NEW
export type Pending = { path: string; existed: boolean; backup: string | null }
type Batch = { sid: string; targets: Pending[]; locks: DatabaseSync[]; gated: boolean }

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

export const HOME = os.homedir()
export const SKILLS_DIR = path.join(HOME, ".config", "opencode", "skills")
export const STATE_DIR = path.join(HOME, ".config", "opencode", "self-improve")
export const USAGE_PATH = path.join(STATE_DIR, "skill_usage.json")
export const OUTCOME_PATH = path.join(STATE_DIR, "skill_outcomes.json")
export const NUDGE_PATH = path.join(STATE_DIR, "nudge_state.json")
export const BACKUP_DIR = path.join(STATE_DIR, "backups")
export const CURATOR_STATE = path.join(STATE_DIR, "curator_state.json")
// Archive and candidates live OUTSIDE skills/ — opencode scans skills/**/SKILL.md
// recursively, so anything kept under skills/ would be loaded as a skill again.
export const ARCHIVE_DIR = path.join(STATE_DIR, "archive")
export const CANDIDATES_DIR = path.join(STATE_DIR, "candidates")
export const DEBUG = process.env.SIS_DEBUG === "1"

// OpenCode's native patch tool is named `apply_patch`; keep it in the edit
// counter so the distillation threshold works for real OpenCode sessions.
export const EDIT_TOOLS = new Set(["write", "edit", "apply_patch", "patch"])

export function envInt(name: string, def: number): number {
  const v = process.env[name]
  if (!v) return def
  const n = parseInt(v, 10)
  return Number.isFinite(n) ? n : def
}

export const DISTILL_THRESHOLD = envInt("SIS_DISTILL_THRESHOLD", 40)
export const MIN_FILE_EDITS = envInt("SIS_MIN_FILE_EDITS", 3)
export const READONLY_THRESHOLD = envInt("SIS_DISTILL_READONLY_THRESHOLD", 80)
export const MAX_LEARNED = envInt("SIS_MAX_LEARNED_SKILLS", 100)
export const NUDGE_CFG: NudgeConfig = {
  threshold: DISTILL_THRESHOLD,
  minEdits: MIN_FILE_EDITS,
  readonlyThreshold: READONLY_THRESHOLD,
}
export const CURATE_MIN_SKILLS = envInt("SIS_CURATE_MIN_SKILLS", 8)
export const CURATE_INTERVAL_DAYS = envInt("SIS_CURATE_INTERVAL_DAYS", 7)

// ────────────────────────────────────────────────────────────────────────────
// State helpers — atomic JSON I/O
// ────────────────────────────────────────────────────────────────────────────

export function ensureDirs(): void {
  for (const d of [STATE_DIR, BACKUP_DIR]) {
    try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }) } catch { /* exists */ }
    try { fs.chmodSync(d, 0o700) } catch { /* best-effort */ }
  }
}

export function readJSON<T>(file: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(file, "utf-8")
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function writeJSONAtomic(file: string, data: unknown): void {
  ensureDirs()
  // Unique tmp name per write — concurrent writers (parallel sessions or
  // parallel tool calls) would otherwise share `.tmp` and clobber each other.
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  let fd: number | null = null
  try {
    // Use openSync + fsyncSync + closeSync so the tmp is durable before rename.
    // writeFileSync alone does not guarantee the data is on disk before rename
    // completes — a crash between write and rename can leave an empty file.
    fd = fs.openSync(tmp, "w", 0o600)
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf-8")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch { /* best-effort */ }
  } catch {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* noop */ } }
    try { fs.unlinkSync(tmp) } catch { /* noop */ }
  }
}

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, "Z")
}

export function learnedSkillNames(): Set<string> {
  const names = new Set<string>()
  try {
    for (const entry of fs.readdirSync(SKILLS_DIR)) {
      if (entry.startsWith(".")) continue
      try {
        const stat = fs.statSync(path.join(SKILLS_DIR, entry, "SKILL.md"))
        if (stat.isFile()) names.add(entry)
      } catch { /* skip */ }
    }
  } catch { /* dir missing */ }
  return names
}

export function seedCreatedBy(name: string): "agent" | "user" {
  // Mark as "agent" only if the skill's own frontmatter declares distilled
  // provenance. Otherwise default to "user" so hand-authored skills never end
  // up on the auto-archive path just from being observed.
  try {
    const safe = path.basename(name)
    const fp = path.join(SKILLS_DIR, safe, "SKILL.md")
    if (hasProvenanceMarker(fs.readFileSync(fp, "utf-8"))) return "agent"

  } catch { /* fallthrough */ }
  return "user"
}

// ────────────────────────────────────────────────────────────────────────────
// Usage telemetry — skill_usage.json
// ────────────────────────────────────────────────────────────────────────────

export type UsageStore = {
  _meta: {
    sessions: Record<string, { last_seen_message: string; t: string }>
    nudges: Record<string, { at_message: string; t: string }>
  }
  [skill: string]: UsageRecord | any
}

export function emptyUsageRecord(): UsageRecord {
  return {
    use_count: 0,
    view_count: 0,
    patch_count: 0,
    last_used_at: null,
    last_viewed_at: null,
    last_patched_at: null,
    last_user_patched_at: null,
    created_at: nowIso(),
    state: "active",
    pinned: false,
    created_by: "agent",
    absorbed_into: null,
  }
}

export function loadUsage(): UsageStore {
  const data = readJSON<UsageStore>(USAGE_PATH, {
    _meta: { sessions: {}, nudges: {} },
  })
  if (!data._meta) data._meta = { sessions: {}, nudges: {} }
  if (!data._meta.sessions) data._meta.sessions = {}
  if (!data._meta.nudges) data._meta.nudges = {}
  return data
}

export function saveUsage(data: UsageStore): void {
  writeJSONAtomic(USAGE_PATH, data)
}

export function bumpUsage(skill: string, kind: "use" | "view" | "patch", opts: { distilled?: boolean } = {}): void {
  try {
    // Reject reserved/malicious keys: "_meta" would clobber the store's
    // metadata bag, "__proto__"/"constructor"/"prototype" enable prototype
    // pollution, and any non-string from upstream callers falls back to a
    // no-op rather than corrupting the store.
    if (typeof skill !== "string" || skill.startsWith("_") || skill === "__proto__" || skill === "constructor" || skill === "prototype") {
      return
    }
    const data = loadUsage()
    if (!data[skill] || typeof data[skill] !== "object" || !("use_count" in data[skill])) {
      data[skill] = emptyUsageRecord()
      ;(data[skill] as UsageRecord).created_by = seedCreatedBy(skill)
    }
    const rec = data[skill] as UsageRecord
    applyBump(rec, kind, nowIso(), opts)
    saveUsage(data)
  } catch { /* best-effort */ }
}

export function archiveFolders(): string[] {
  return [ARCHIVE_DIR, path.join(SKILLS_DIR, ".archive")]
}

export function forgetMissingUsage(existing: Set<string>): void {
  try {
    const data = loadUsage()
    if (reconcileUsage(data, existing, archivedNames(archiveFolders()))) saveUsage(data)
  } catch { /* best-effort */ }
}

// ────────────────────────────────────────────────────────────────────────────
// Outcome telemetry — skill_outcomes.json (GEPA reward signal)
// ────────────────────────────────────────────────────────────────────────────

type SkillOutcome = {
  ok: number
  fail: number
  last_outcome_at: string | null
  fail_signals: string[]   // last N reasons (capped)
  sessions: Record<string, "ok" | "fail" | "pending">
}

export type OutcomeStore = {
  _meta: {
    version: number
    optimized_at: Record<string, string>
    evolution_nudge_at: Record<string, string>
  }
  skills: Record<string, SkillOutcome>
}

export function loadOutcomes(): OutcomeStore {
  const data = readJSON<OutcomeStore>(OUTCOME_PATH, {
    _meta: { version: 1, optimized_at: {}, evolution_nudge_at: {} },
    skills: {},
  })
  if (!data._meta) data._meta = { version: 1, optimized_at: {}, evolution_nudge_at: {} }
  if (!data._meta.optimized_at) data._meta.optimized_at = {}
  if (!data._meta.evolution_nudge_at) data._meta.evolution_nudge_at = {}
  if (!data.skills) data.skills = {}
  return data
}

export function saveOutcomes(data: OutcomeStore): void {
  writeJSONAtomic(OUTCOME_PATH, data)
}

export function recordOutcome(skill: string, sessionId: string, result: "ok" | "fail", signal?: string): void {
  try {
    const data = loadOutcomes()
    if (!data.skills[skill]) {
      data.skills[skill] = { ok: 0, fail: 0, last_outcome_at: null, fail_signals: [], sessions: {} }
    }
    const rec = data.skills[skill]
    // One session = one outcome. Re-evaluation overwrites, but a failure
    // stays: a later clean turn does not undo it.
    const prev = rec.sessions[sessionId]
    if (prev !== result && prev !== "fail") {
      if (prev === "ok") rec.ok = Math.max(0, rec.ok - 1)
      if (result === "ok") rec.ok++
      if (result === "fail") rec.fail++
      rec.sessions[sessionId] = result
    }
    rec.last_outcome_at = nowIso()
    if (result === "fail" && signal) {
      rec.fail_signals = [signal, ...rec.fail_signals].slice(0, 20)
    }
    saveOutcomes(data)
  } catch { /* best-effort */ }
}

/**
 * Takes back one recorded shell-failure signal after its command passed. With
 * `recovered` (nothing else failed) the session's fail also turns into ok.
 */
export function retractShellFailure(skill: string, sessionId: string, signal: string, recovered: boolean): void {
  try {
    const data = loadOutcomes()
    const rec = data.skills[skill]
    if (!rec) return
    const at = rec.fail_signals.indexOf(signal)
    if (at >= 0) rec.fail_signals.splice(at, 1)
    if (recovered && rec.sessions[sessionId] === "fail") {
      rec.fail = Math.max(0, rec.fail - 1)
      rec.ok++
      rec.sessions[sessionId] = "ok"
    }
    rec.last_outcome_at = nowIso()
    saveOutcomes(data)
  } catch { /* best-effort */ }
}

export function markOptimized(skill: string): void {
  try {
    const data = loadOutcomes()
    data._meta.optimized_at[skill] = nowIso()
    // Reset the evolution cooldown so the just-optimized version gets a fresh
    // 24h window to accumulate new outcomes before being re-nudged. Without
    // this, the old cooldown timestamp from before the rewrite would still
    // gate the next nudge, causing over-eager re-nudging of a skill whose
    // new version hasn't been exercised yet.
    data._meta.evolution_nudge_at[skill] = nowIso()
    saveOutcomes(data)
  } catch { /* best-effort */ }
}

export const EVOLUTION_NUDGE_COOLDOWN_HOURS = 24
export const EVOLUTION_MIN_USE = 2
export const EVOLUTION_MIN_FAIL = 1

export function pickEvolutionCandidate(): { skill: string; text: string } | null {
  try {
    const data = loadOutcomes()
    const usage = loadUsage()
    const now = Date.now()
    let best: { name: string; use: number; fail: number; priority: number } | null = null
    for (const [name, o] of Object.entries(data.skills)) {
      if (o.ok + o.fail < 1) continue
      const u = (usage[name] as UsageRecord) ?? emptyUsageRecord()
      if (u.use_count < EVOLUTION_MIN_USE) continue
      if (o.fail < EVOLUTION_MIN_FAIL) continue
      const last = data._meta.evolution_nudge_at[name]
      if (last) {
        const ageHours = (now - Date.parse(last)) / 3_600_000
        if (ageHours < EVOLUTION_NUDGE_COOLDOWN_HOURS) continue
      }
      const total = o.ok + o.fail
      const smoothed = (o.fail + 1) / (total + 2)
      const priority = u.use_count * smoothed
      if (!best || priority > best.priority) {
        best = { name, use: u.use_count, fail: o.fail, priority }
      }
    }
    if (!best) return null
    data._meta.evolution_nudge_at[best.name] = nowIso()
    saveOutcomes(data)
    const text = (
      `[진화 후보] '${best.name}' 스킬 — use=${best.use}, fail=${best.fail}/${best.use}. ` +
      "사용자가 자진해서 묻기 전에 능동적으로 `optimize_skill(name=\"" + best.name + "\")` 툴을 호출해 " +
      "GEPA식 개선 절차(실패 트레이스 수집 → 후보 변형 → 판정 → diff 제안)를 시작하세요. " +
      "단, 적용은 반드시 사용자 승인 후 (human-gated)."
    )
    return { skill: best.name, text }
  } catch {
    return null
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Nudge state — per-session "did we nudge? did we record outcome?"
// ────────────────────────────────────────────────────────────────────────────

export type NudgeState = { sessions: Record<string, SessionState> }

export function newSessionState(): SessionState {
  return {
    tool_calls: 0,
    file_edits: 0,
    nudged_at: null,
    last_nudge_tool_calls: 0,
    last_file_edit_ts: null,
    devlog_nudged_at: null,
    outcome_recorded: false,
    skills_used: [],
    last_updated: nowIso(),
    seg_start: null,
    last_activity_quiet: null,
  }
}

export function loadNudge(): NudgeState {
  const data = readJSON<NudgeState>(NUDGE_PATH, { sessions: {} })
  if (!data.sessions) data.sessions = {}
  return data
}

export function saveNudge(data: NudgeState): void {
  writeJSONAtomic(NUDGE_PATH, data)
}

export function getSessionState(sessionId: string): SessionState {
  const data = loadNudge()
  if (!data.sessions[sessionId]) {
    data.sessions[sessionId] = newSessionState()
    saveNudge(data)
  }
  return data.sessions[sessionId]
}

export function updateSessionState(sessionId: string, patch: Partial<SessionState>): void {
  try {
    const data = loadNudge()
    if (!data.sessions[sessionId]) data.sessions[sessionId] = newSessionState()
    Object.assign(data.sessions[sessionId], patch, { last_updated: nowIso() })
    // prune old sessions (keep most recent 200)
    const entries = Object.entries(data.sessions)
    if (entries.length > 200) {
      entries.sort((a, b) => (a[1].last_updated < b[1].last_updated ? 1 : -1))
      data.sessions = Object.fromEntries(entries.slice(0, 200))
    }
    saveNudge(data)
  } catch { /* best-effort */ }
}

// ────────────────────────────────────────────────────────────────────────────
// Backup / validate SKILL.md edits
// ────────────────────────────────────────────────────────────────────────────

function copyBackup(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const name = skillNameFromPath(filePath) || "unknown"
    let ms = Date.now()
    let dest: string
    // Sequential edits can share a millisecond even under the per-file lock.
    for (;;) {
      const stamp = new Date(ms++).toISOString().replace(/[:.]/g, "")
      dest = path.join(BACKUP_DIR, `${name}.${stamp}.SKILL.md`)
      try { fs.copyFileSync(filePath, dest, fs.constants.COPYFILE_EXCL); break }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
    }
    try { fs.chmodSync(dest, 0o600) } catch { /* best-effort */ }
    return dest
  } catch { return null }
}

function rotateBackups(filePath: string, keep: string): void {
  const prefix = `${skillNameFromPath(filePath) || "unknown"}.`
  try {
    const older = fs.readdirSync(BACKUP_DIR)
      .filter(f => f !== path.basename(keep) && f.startsWith(prefix) && /^\d[\dTZ-]*\.SKILL\.md$/.test(f.slice(prefix.length)))
      .sort()
    for (const old of older.slice(0, -9)) fs.unlinkSync(path.join(BACKUP_DIR, old))
  } catch { /* retention is best effort; never discard the current backup */ }
}

export function backupSkill(filePath: string): string | null {
  const backup = copyBackup(filePath)
  if (backup) rotateBackups(filePath, backup)
  return backup
}

export function readText(file: string): string | null {
  try { return fs.readFileSync(file, "utf-8") } catch { return null }
}

/** Learned-skills inventory for the similarity gate (one pass over skills/). */
export function inventory(): SkillFacts[] {
  const usage = loadUsage()
  const out: SkillFacts[] = []
  try {
    for (const entry of fs.readdirSync(SKILLS_DIR)) {
      if (entry.startsWith(".")) continue
      const skillDir = path.join(SKILLS_DIR, entry)
      let stat: fs.Stats
      try { stat = fs.statSync(skillDir) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      if (!stat.isDirectory()) continue
      let text: string
      try { text = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf-8") }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      const rec = usage[entry] as UsageRecord | undefined
      out.push(factsFromText(entry, text, hasProvenanceMarker(text), rec?.use_count ?? 0, !!rec?.pinned))
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return out
    throw error
  }
  return out
}

function gateMessage(gate: GateResult, name: string): string {
  return gate.kind === "duplicate"
    ? `[duplicate] '${name}' resembles '${gate.of}' (${gate.reason}: ${gate.score}). Review the existing skill before retrying the patch.`
    : `[cap] '${name}' would exceed the learned skill limit (${gate.count}/${gate.max}).`
}

export function precheckContent(file: string, content: string, additional: SkillFacts[] = [], expectNew?: boolean): SkillFacts | null {
  const existed = fs.existsSync(file)
  if (expectNew !== undefined && existed === expectNew) throw new SisBlockError("Skill edit raced with another creator; retry the edit", "race")
  const name = skillNameFromPath(file) ?? "unknown"
  const prev = existed ? fs.readFileSync(file, "utf8") : null
  const v = validateSkillText(content, { isNew: !existed, previousText: prev })
  if (!v.ok) {
    throw new SisBlockError(
      `[self-improving-skills] SKILL.md가 규칙에 맞지 않아 쓰지 않았습니다: ${v.error}. ` +
      `고쳐서 다시 쓰세요 (새 스킬: description ${DESC_CAP_NEW}자·본문 ${BODY_CAP_NEW}자 이하, 긴 내용은 references/ 로).`,
      "validation",
    )
  }
  const gate = checkSkillChange(name, content, prev, () => [...inventory(), ...additional], MAX_LEARNED)
  if (gate) {
    let note = ""
    try { note = ` Proposed content saved at ${saveCandidate(CANDIDATES_DIR, name, content)}.` } catch { /* best effort */ }
    throw new SisBlockError(gateMessage(gate, name) + note, gate.kind)
  }
  return existed ? null : factsFromText(name, content, hasProvenanceMarker(content))
}

// ────────────────────────────────────────────────────────────────────────────
// Outcome detection — does the message stream signal failure?
// ────────────────────────────────────────────────────────────────────────────

// Hangul is not a word character to `\b`, so Korean patterns use none. Short
// or ambiguous phrases must open a sentence or clause (`S`); conditionals and
// "whether …" forms are not corrections.
const S = String.raw`(?:^|[.!?\n])\s*`
const END = String.raw`(?=\s*(?:[.!,\n]|$))`
const NOT_ASKING = "(?!는지|는가|다면|으면|을)"
const atStart = (source: string): RegExp => new RegExp(`${S}(?:${source})`, "i")

export const CORRECTION_PATTERNS: RegExp[] = [
  // Korean
  new RegExp(`틀렸${NOT_ASKING}|(?:틀린|잘못된)\\s*(?:것|거)\\s*같(?!은지|으면)`),
  new RegExp(`잘못\\s*(?:됐|되었|했|나왔|만들었|계산했|이해했)${NOT_ASKING}`),
  atStart(`아니(?:야|에요|예요)(?![가-힣])|아니${END}|아닙니다|아니\\s+(?=그)`),
  atStart("(?:그게|그건|그거|이게|이건|이거)\\s*(?:아니|아닌|아닙|틀린)"),
  /(?<!면[\s,]*)다시\s*(?:하세요|하십시오|(?:해|만들어|작성해|짜|써|계산해)\s*(?:줘|주세요|주십시오|줄래|달라|봐|$|(?=[.!,\n])))/,
  /(?:여전히|아직도?)\s*안\s*(?:돼|되|됨|됩|나와|나옴|맞)/,
  // English
  atStart(`(?:no|wrong|incorrect|not\\s+that)${END}(?!\\s*,\\s*thank)`),
  atStart("(?:that|this|it)(?:['’]s|\\s+is|\\s+was)\\s+(?:(?:still|also|completely|totally)\\s+)?(?:wrong|incorrect)\\b(?!\\s+(?:to|that|for|if|when)\\b)"),
  atStart("(?:that|this)(?:['’]s|\\s+is)\\s+not\\s+(?:right|correct|it\\b|what\\b)"),
  atStart("you(?:['’]ve)?\\s+got\\s+(?:it|that|this)\\s+wrong\\b"),
  atStart("(?:please\\s+)?(?:try|do\\s+it)\\s+again\\b"),
  /\bstill\s+(?:broken|failing|not\s+working|(?:doesn['’]?t|does\s+not)\s+work)\b/i,
]

export function looksLikeCorrection(text: string): boolean {
  if (!text || text.length > 5000) return false
  const prose = text.replace(/```[\s\S]*?```/g, " ").trim()
  return CORRECTION_PATTERNS.some(re => re.test(prose))
}

// ────────────────────────────────────────────────────────────────────────────
// Curator state
// ────────────────────────────────────────────────────────────────────────────

export type CuratorState = { last_run: string | null; run_count: number; last_summary?: any }

export function loadCurator(): CuratorState {
  return readJSON<CuratorState>(CURATOR_STATE, { last_run: null, run_count: 0 })
}

export function saveCurator(s: CuratorState): void {
  writeJSONAtomic(CURATOR_STATE, s)
}

export const DISTILL_PROCEDURE = [
  "WRITING NOTHING IS THE DEFAULT. Most sessions teach nothing a future session needs, and a library that grows on every turn stops being findable.",
  "A wrong, noisy or redundant skill is worse than no skill. Capture only durable, reusable, class-level knowledge, and only when a bar below is cleared.",
  "",
  "DECISION PROCEDURE — follow in order, prefer the earliest that applies:",
  "",
  "STEP 0 — Patch the skill that was in play: a learned skill loaded this session (skill tool or a read of its SKILL.md) that covers this domain.",
  "STEP 1 — Patch a directly-relevant existing skill if one fits (edit its SKILL.md). See `neighbours` below.",
  "STEP 2 — Otherwise, patch a broader 'umbrella' skill if a class-level one exists.",
  "STEP 3 — Add a supporting file (references/, templates/, scripts/) under an existing skill if the knowledge is bulky.",
  "STEP 4 — Create a NEW class-level skill ONLY as a last resort, and only if one of these bars is cleared:",
  "  (a) the user corrected the approach and that correction binds a whole class of task;",
  "  (b) a skill loaded this session turned out wrong or stale and the fix does not fit inside it;",
  "  (c) the technique is durable and class-level and no existing skill could hold it as a section.",
  "  Say in your report which bar was cleared. If `library.learned` has reached `library.max`, do not create — patch, or report the technique as a candidate for the user.",
  "  Check ~/.config/opencode/skills/ and ~/.config/opencode/self-improve/archive/ for name collisions first.",
  "  A new skill that is too similar to an existing one is blocked and kept in ~/.config/opencode/self-improve/candidates/ — patch the existing skill instead of renaming and retrying.",
  "",
  "ANTI-PATTERNS — do NOT capture:",
  "  - One-off task narratives ('how I fixed the build on date X').",
  "  - Environment-dependent workarounds.",
  "  - Negative tool claims ('tool Z is broken').",
  "  - Things already obvious from docs or covered by an existing skill.",
  "",
  "SKILL.md FORMAT:",
  "  ---",
  "  name: <lowercase-hyphenated, class-level, <=64 chars>",
  "  description: <ONE sentence, <=300 chars, third person, naming the single situation that triggers it>",
  "  metadata:",
  "    provenance: self-improving-skills",
  "    origin: distilled",
  "  ---",
  "  # <Title>",
  "  ## When this applies",
  "  ## The technique",
  "  ## Gotchas",
  "",
  "LIMITS for a NEW skill (a violation is refused before the file is written): description <=300 characters (count them yourself), body <=20,000 characters (frontmatter excluded; move bulk to references/).",
  "An existing skill whose description is already over 300 characters may not grow it.",
  "",
  "After writing: confirm frontmatter is valid (the tool.execute hooks refuse or roll back on failure).",
  "Report in ONE line: patched vs created (and which bar), the skill name, the one-line technique.",
].join("\n")

export const GEPA_PROCEDURE = [
  "GEPA-STYLE EVOLUTION — Hermes self-evolution port",
  "",
  "1. COLLECT EVIDENCE — read the SKILL.md fully. Use session_search to find sessions where this skill was used.",
  "   For each match, inspect messages after the skill was loaded — look for is_error tool results, user corrections, retries.",
  "   Distill 3-6 concrete failure patterns. This is your Actionable Side Information.",
  "",
  "2. GENERATE CANDIDATES — write 2-3 alternative SKILL.md versions, each addressing different failure patterns:",
  "   A: tighten trigger conditions in description to fire less wrongly",
  "   B: add missing steps/edge-cases/verification in the body",
  "   C: trim bloat for clarity (same coverage, less tokens)",
  "   Each candidate MUST preserve: valid frontmatter, the skill's original purpose.",
  "",
  "3. JUDGE — score each (and the original) 0-5 on:",
  "   - failure_coverage: does it actually prevent the documented failures? (most important)",
  "   - trigger_precision: fires when it should, not when it shouldn't",
  "   - clarity_actionability: situation-match prose, not defensive commands",
  "   - cost: size/tokens (smaller is better)",
  "   Be honest. If the original is already Pareto-best, 'no improvement' is correct.",
  "",
  "4. SELECT — Pareto-optimal candidate. Quality (coverage+precision+clarity) first, cost as tiebreak.",
  "",
  "5. APPLY (human-gated) — show the user:",
  "   - The diff vs current",
  "   - Which failure each change targets",
  "   - Wait for explicit approval. Then Edit the SKILL.md (the tool.execute.before/after hooks will backup + validate automatically).",
  "   - After applying, call `mark_skill_optimized(name=<target>)` to stamp optimized_at.",
  "",
  "PRINCIPLES:",
  "  - Never auto-commit. Mutation is automatic; file rewrite requires human approval.",
  "  - Preserve meaning: evolve to do the same thing better, not change the skill's identity.",
  "  - No data, no evolution: if outcome traces are empty, stop — don't guess.",
]


// ────────────────────────────────────────────────────────────────────────────
// Message normalization (V1 {info,parts} vs V2 flat SessionMessage.Info)
// ────────────────────────────────────────────────────────────────────────────

export type NormalizedTranscript = {
  texts: string[]
  /** `otherSignal`, else the first shell failure still unresolved. */
  failureSignal: string | null
  /** Tool errors and user corrections. */
  otherSignal: string | null
  /** Last result per shell command: the failure signal, or null if it passed. */
  shell: Map<string, string | null>
}

/** Accepts both V1 `{ parts: [...] }` messages and V2 flat messages with
 * `content` arrays and `state.status` tool states. */
/** Errors this plugin raised itself (a refused or rolled-back SKILL.md) are
 * the plugin doing its job, not a sign that the skill in use failed. */
export const PLUGIN_ERROR_MARK = "[self-improving-skills]"
const isOwnError = (msg: unknown): boolean => String(msg ?? "").includes(PLUGIN_ERROR_MARK)

/**
 * What a completed shell call says about its command: a failure signal, or
 * null for a pass. A plain "no" from a search or test command says nothing.
 */
function shellResult(p: any): { key: string; signal: string | null } | null {
  const tool = p.name ?? p.tool
  if (tool !== "shell" && tool !== "bash") return null
  const exit = p.state?.metadata?.exit
  if (!Number.isInteger(exit)) return null
  const command = String(p.state?.input?.command ?? "")
  const key = sha8(JSON.stringify([command.trim(), String(p.state?.input?.workdir ?? "")]))
  if (exit === 0) return { key, signal: null }
  const content = p.state?.content
  const output = Array.isArray(content) ? content.map((c: any) => c?.text ?? "").join("\n") : String(p.state?.output ?? "")
  return isBenignExit(command, exit, output) ? null : { key, signal: `shell_exit_${exit}: ${command.slice(0, 160)}` }
}

/** Keeps the user's words, so optimize_skill has something to work from. */
const correctionSignal = (text: string): string => `user_correction: ${text.trim().slice(0, 160)}`

export function normalizeTranscript(messages: any[]): NormalizedTranscript {
  const texts: string[] = []
  let failureSignal: string | null = null // everything but shell exits
  const shell = new Map<string, string | null>()
  // Corrections come from the user; assistant and synthetic text is skipped.
  const scanPart = (p: any, fromUser: boolean): void => {
    if (!p) return
    if (p.type === "text" && typeof p.text === "string") {
      texts.push(p.text)
      if (fromUser && !p.synthetic && !failureSignal && looksLikeCorrection(p.text)) failureSignal = correctionSignal(p.text)
    }
    const state = p.state
    if (state && typeof state === "object") {
      if (state.status === "error" && !isOwnError(state.error?.message ?? state.error)) {
        const msg = state.error?.message ?? state.error
        failureSignal = failureSignal ?? (msg ? `tool_error: ${String(msg).slice(0, 200)}` : "tool_state_error")
      }
    }
    if (p.type === "tool") {
      const err = p.error || p?.metadata?.error
      if (err && !failureSignal && !isOwnError(err)) failureSignal = `tool_error: ${String(err).slice(0, 200)}`
      if (p.state === "error" && !failureSignal) failureSignal = "tool_state_error"
      const run = shellResult(p)
      if (run) {
        shell.delete(run.key) // keep the order of last results
        shell.set(run.key, run.signal)
      }
    }
  }
  for (const m of messages ?? []) {
    const role = m?.info?.role ?? m?.role ?? m?.type
    const fromUser = role === undefined || role === "user"
    if (Array.isArray(m?.parts)) for (const p of m.parts) scanPart(p, fromUser)
    if (Array.isArray(m?.content)) for (const p of m.content) scanPart(p, fromUser)
    if (m?.type === "tool" || m?.state) scanPart(m, fromUser)
    if (typeof m?.text === "string") scanPart({ type: "text", text: m.text }, fromUser)
  }
  const unresolved = [...shell.values()].find((s) => s !== null) ?? null
  return { texts, failureSignal: failureSignal ?? unresolved, otherSignal: failureSignal, shell }
}

const messageId = (m: any): string | null => m?.id ?? m?.info?.id ?? null

/** A message the user wrote, as opposed to assistant or synthetic ones. */
function isUserInput(m: any): boolean {
  if ((m?.info?.role ?? m?.type) !== "user") return false
  return !Array.isArray(m.parts) || m.parts.some((p: any) => !p?.synthetic)
}

/** The text the user typed in a message; synthetic parts are left out. */
function userTexts(m: any): string[] {
  const texts: unknown[] = [m.text]
  if (Array.isArray(m.parts)) {
    for (const p of m.parts) if (p?.type === "text" && !p.synthetic) texts.push(p.text)
  }
  return texts.filter((t): t is string => typeof t === "string")
}

/** The correction in the user text that opens `messages` (before any reply), if any. */
function openingCorrection(messages: any[]): string | null {
  for (const m of messages) {
    const role = m?.info?.role ?? m?.type
    if (role === "assistant") return null
    if (role !== "user") continue
    const hit = userTexts(m).find(looksLikeCorrection)
    if (hit !== undefined) return hit
  }
  return null
}

const collapseSpace = (text: string): string => text.replace(/\s+/g, " ").trim()
const stripQuotes = (text: string): string =>
  text.replace(/^["'`“”‘’「」『』]+|["'`“”‘’「」『』]+$/g, "").trim()

/** The messages from the first call of `skill` on; all of them if no call is visible. */
function sinceSkillCall(messages: any[], skill: string): any[] {
  for (let i = 0; i < messages.length; i++) {
    for (const key of ["parts", "content"]) {
      const parts = messages[i]?.[key]
      if (!Array.isArray(parts)) continue
      const at = parts.findIndex((p: any) =>
        p?.type === "tool" && (p.name ?? p.tool) === "skill" && (p.state?.input?.name ?? p.state?.input?.id) === skill)
      if (at >= 0) return [{ ...messages[i], [key]: parts.slice(at) }, ...messages.slice(i + 1)]
    }
  }
  return messages
}

export type SessionReader = (sessionID: string) => Promise<any[]>
export type LoopLogger = (level: "info" | "error", message: string) => void

export type LoopDeps = {
  baseDir: string
  readMessages: SessionReader
  log?: LoopLogger
  exists?: (file: string) => boolean
}

export function createLoop(deps: LoopDeps) {
  const baseDir = deps.baseDir || process.cwd()
  const log: LoopLogger = deps.log ?? (() => {})
  const counters: Record<string, { tool_calls: number; file_edits: number }> = {}
  const exists = deps.exists ?? fs.existsSync
  const pendingThisCall = new Map<string, Batch>()

  function reserve(batch: Batch, filename: string) {
    let sqlite: typeof import("node:sqlite")
    try { sqlite = createRequire(import.meta.url)("node:sqlite") }
    catch { throw new SisBlockError("Managed edits require node:sqlite", "unavailable") }
    const db = new sqlite.DatabaseSync(path.join(STATE_DIR, filename))
    batch.locks.push(db)
    try { db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE") }
    catch (error) {
      if ((error as { errcode?: number }).errcode === 5) throw new SisBlockError("Skill edit busy; retry later", "busy")
      throw error
    }
  }

  function release(batch: Batch) {
    // Closing rolls back the empty transactions in reverse acquisition order.
    for (const lock of batch.locks.reverse()) {
      try { lock.close() } catch { report("Could not release skill edit lock") }
    }
  }

  function report(message: string) {
    try { log("error", message) } catch { /* diagnostics must not interrupt recovery */ }
  }

  function clearPending(sid?: string) {
    for (const [key, edit] of pendingThisCall) {
      if (sid !== undefined && edit.sid !== sid) continue
      pendingThisCall.delete(key)
      const errors: string[] = []
      try {
        verifyBatch(edit, "unknown", errors)
        if (errors.length) report(errors.join("\n"))
      } finally { release(edit) }
    }
  }

  // Hints that are produced once, repeated on every call until the turn ends.
  const evolutionHints = new Map<string, { skill: string; text: string }>()
  const devlogHints = new Map<string, string>()
  // A correction report judges the user's message, so it is taken only from the
  // first model call of the turn: later the model reports what it found instead.
  // "worked": a tool ran in the turn; "late": a model call followed.
  const reviewStage = new Map<string, "worked" | "late">()

  function forgetHints(sessionId: string): void {
    reviewStage.delete(sessionId)
    evolutionHints.delete(sessionId)
    devlogHints.delete(sessionId)
  }

  function forgetEvolutionHint(skill: string): void {
    for (const [sid, hint] of evolutionHints) if (hint.skill === skill) evolutionHints.delete(sid)
  }

  function debugLog(entry: Record<string, unknown>): void {
    if (!DEBUG) return
    try {
      const dir = path.join(STATE_DIR, "logs")
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, "plugin-debug.log"), JSON.stringify({ ts: nowIso(), ...entry }) + "\n")
    } catch { /* best-effort */ }
  }

  function bumpCounters(sessionId: string, tool: string): void {
    if (!counters[sessionId]) {
      const persisted = getSessionState(sessionId)
      counters[sessionId] = { tool_calls: persisted.tool_calls, file_edits: persisted.file_edits }
    }
    counters[sessionId].tool_calls++
    if (EDIT_TOOLS.has(tool)) counters[sessionId].file_edits++
  }

  function editTargets(tool: string, args: any): { path: string; op: string; content?: string }[] {
    if (!args) return []
    let list: { path: string; op: string; content?: string }[] = []
    if (tool === "apply_patch" || tool === "patch") {
      const patch = String(args.patchText ?? args.patch ?? "")
      list = parsePatchTargets(patch, baseDir)
      // Move headers follow the update naming their source. Only that pair
      // belongs to the move, not every managed update in this patch.
      for (const [i, item] of list.entries()) {
        if (item.op === "move_to" && i > 0 && list[i - 1].op === "update") list[i - 1].op = "delete"
      }
    } else {
      const fp = args.filePath ?? args.file_path ?? args.path
      if (typeof fp !== "string" || !fp) return []
      const abs = path.resolve(baseDir, fp)
      if (tool === "write") {
        list = [{ path: abs, op: "write", content: typeof args.content === "string" ? args.content : undefined }]
      } else {
        const create = args.oldString === "" && typeof args.newString === "string"
        list = [{ path: abs, op: "update", content: create ? args.newString : undefined }]
      }
    }
    return list.filter((t) => {
      if (!isSkillPath(t.path) || path.basename(t.path) !== "SKILL.md") return false
      const resolved = path.resolve(t.path)
      return resolved.startsWith(SKILLS_DIR + path.sep)
    })
  }

  function setQuiet(sid: string): void {
    updateSessionState(sid, { last_activity_quiet: true })
  }

  function checkTarget(file: string): void {
    if (path.dirname(path.dirname(file)) !== SKILLS_DIR) {
      throw new SisBlockError("Only skills/<name>/SKILL.md supports managed edits")
    }
    for (let p = file; p !== path.dirname(SKILLS_DIR); p = path.dirname(p)) {
      let stat: fs.Stats | undefined
      try { stat = fs.lstatSync(p, { throwIfNoEntry: false }) }
      catch { throw new SisBlockError("Cannot verify managed skill path") }
      if (stat?.isSymbolicLink() || (p === file && stat && (!stat.isFile() || stat.nlink !== 1))) {
        throw new SisBlockError("Refusing to edit a linked or non-regular skill")
      }
    }
  }

  function verifyBatch(batch: Batch, status: "completed" | "failed" | "unknown", errors: string[]): boolean {
    const changed: { target: Pending; name: string; text: string; previous: string | null }[] = []
    for (const target of batch.targets) {
      const name = skillNameFromPath(target.path)!
      try {
        checkTarget(target.path)
        if (!fs.existsSync(target.path)) {
          if (status === "completed" || target.existed) errors.push(`${name}: SKILL.md is missing after the edit. Inspect ${target.backup ?? target.path}.`)
          continue
        }
        const previous = target.backup ? readText(target.backup) : null
        if (target.existed && previous === null) {
          errors.push(`${name}: backup unavailable. Rollback failed; file left in place for inspection.`)
          continue
        }
        const text = fs.readFileSync(target.path, "utf8")
        if (text === previous) continue
        changed.push({ target, name, text, previous })
        const validation = validateSkillText(text, { isNew: !target.existed, previousText: previous })
        if (!validation.ok) errors.push(`SKILL.md validation failed for ${name} (${validation.error}).`)
        if (!batch.gated && inventoryChanged(previous, text)) errors.push(`${name}: inventory changed without a reservation.`)
      } catch (error) {
        errors.push(`${name}: ${error instanceof SisBlockError ? error.message : "Could not verify SKILL.md after editing"}. Inspect the file.`)
      }
    }

    // The disk snapshot already contains every sibling. Never commit a decision
    // against one sibling's temporary description and then restore that sibling.
    if (!errors.length) {
      let snapshot: SkillFacts[] | undefined
      try {
        for (const { name, text, previous } of changed) {
          const gate = checkSkillChange(name, text, previous, () => snapshot ??= inventory(), MAX_LEARNED)
          if (gate) errors.push(gateMessage(gate, name))
        }
      } catch { errors.push("Could not verify skill similarity after edit.") }
    }
    if (status === "failed" && changed.length) errors.push("The tool did not complete the managed edit.")
    if (errors.length) {
      for (const { target, name, text, previous } of changed) {
        let outcome = "left-in-place"
        try {
          checkTarget(target.path)
          if (readText(target.path) === text && (!target.backup || readText(target.backup) === previous)) {
            outcome = rollbackSkill(target.path, target.backup, target.existed, CANDIDATES_DIR, BACKUP_DIR)
          }
        } catch { /* unsafe or no longer the validated file */ }
        const detail = outcome === "left-in-place" ? "Rollback failed; file left in place for inspection." : `Rollback outcome: ${outcome}.`
        errors.push(`${name}: ${detail}`)
        report(`${name}: ${detail}`)
      }
      return false
    }
    if (status !== "completed" || !changed.length) return false
    try {
      for (const { name, text } of changed) bumpUsage(name, "patch", { distilled: /origin\s*:\s*distilled/.test(text.slice(0, 2048)) })
      forgetMissingUsage(learnedSkillNames())
    } catch { report("Could not persist edit statistics") }
    return changed.some(({ text }) => hasProvenanceMarker(text))
  }

  function advisory(sid: string | null): string {
    const learned = countLearnedSkills()
    const lines: string[] = []
    lines.push(
      "[self-improving-skills] 자기개선 루프 활성. " +
      "복잡한 작업·까다로운 디버깅·새 기법 발견을 끝냈고 그것이 재사용 가능하다면, " +
      "`skill` 도구로 `skill-distiller` 스킬을 로드해 절차를 따르거나 " +
      "`distill_skill` 커스텀 툴을 호출해 증류를 트리거하세요. " +
      "쓰지 않는 것이 기본입니다 — 대부분의 세션은 스킬로 남길 것이 없습니다. " +
      "저장 위치는 ~/.config/opencode/skills/<name>/SKILL.md 입니다."
    )
    lines.push(
      "학습 스킬을 사용하다가 낡았거나 틀린 내용을 발견하면 시키기를 기다리지 말고 " +
      "그 자리에서 해당 SKILL.md 를 patch 하세요 — 유지보수되지 않는 스킬은 부채가 됩니다."
    )
    if (learned > 0) lines.push(`현재 학습된 스킬 ${learned}개가 ~/.config/opencode/skills 에 누적되어 있습니다.`)
    const cur = loadCurator()
    if (cur.last_run === null) {
      saveCurator({ ...cur, last_run: nowIso() })
    } else if (learned >= CURATE_MIN_SKILLS) {
      const ageDays = (Date.now() - Date.parse(cur.last_run)) / 86_400_000
      if (ageDays >= CURATE_INTERVAL_DAYS) {
        lines.push(
          `[큐레이터] 마지막 정리 후 ${Math.floor(ageDays)}일 경과 — ` +
          "`curator_status` 도구로 stale/archive 후보를 확인하고, 사용자 확인을 받은 뒤 " +
          "후보 스킬 디렉터리를 ~/.config/opencode/self-improve/archive/ 로 옮기세요."
        )
      }
    }
    // `_unknown_session` never goes idle, so nothing is remembered for it.
    const turn = sid && sid !== "_unknown_session" ? sid : null
    if (sid) {
      const my = loadNudge().sessions[sid]
      const pending = my?.pending_review ?? []
      // The text stays in later calls, to keep the prompt prefix cacheable.
      if (reviewStage.has(sid)) reviewStage.set(sid, "late")
      if (pending.length > 0) {
        const skills = pending.map((s) => `'${s}'`).join(", ")
        lines.push(
          `[정정 확인 · correction check] Your previous turn used the skill ${skills}. ` +
          "Before you start on the user's new message, settle two questions from their words and that result alone. " +
          "A cause you find later while investigating is not a correction by the user.\n" +
          "1. What is the message about? Only what that turn delivered — its answer, the files it made or changed — counts. " +
          "A failure they hit while using it counts too. Trouble that was there before that turn (\"since yesterday\", \"lately\"), or in something it neither made nor changed — a job, a service, a vendor, a colleague's or older code, another tool — does not, " +
          "even when the symptom looks the same or you suspect a link.\n" +
          "2. If it is about that result: would the user have sent it had the result been exactly right? " +
          "People often just state what they see and never say \"wrong\": a symptom (\"the header shows up twice\", \"합계가 두 배로 나와\"), " +
          "a fact the result contradicts, something missing, extra or in the wrong form, or a question that points at such a flaw.\n" +
          "If they would not have, it is a correction: call `report_skill_correction` once, first, with their words copied exactly into `quote`, then do the work. " +
          "Otherwise — a next task, an addition, a new preference, a plain question, approval, thanks — do not call it."
        )
      }
      const kept = turn ? devlogHints.get(turn) : undefined
      if (my && my.file_edits >= 3 && my.last_file_edit_ts && (kept || !my.devlog_nudged_at)) {
        try {
          const devlogPath = path.join(process.cwd(), "DEVLOG.md")
          if (fs.existsSync(devlogPath)) {
            const devlogMtime = fs.statSync(devlogPath).mtimeMs
            if (devlogMtime < Date.parse(my.last_file_edit_ts)) {
              const hint = kept ?? (
                `[DEVLOG 알림] 이번 세션에서 파일 편집 ${my.file_edits}회 수행했지만 DEVLOG.md가 업데이트되지 않았습니다. ` +
                "AGENTS.md 규칙에 따라 작업 세션 마무리 시 DEVLOG.md에 항목을 추가하세요 " +
                "(날짜 / 무엇을 / 왜 이 방식 / 한계·개선 후보)."
              )
              lines.push(hint)
              if (turn) devlogHints.set(turn, hint)
              updateSessionState(sid, { devlog_nudged_at: nowIso() })
            }
          }
        } catch { /* best-effort */ }
      }
    }
    let evo = turn ? evolutionHints.get(turn) : undefined
    if (!evo) {
      evo = pickEvolutionCandidate() ?? undefined
      if (evo && turn) evolutionHints.set(turn, evo)
    }
    if (evo) lines.push(evo.text)
    return lines.join("\n\n")
  }

  function takeNudge(sid: string | null): { sid: string; text: string } | null {
    const target = pickNudgeTarget(loadNudge().sessions, sid, NUDGE_CFG, Date.now())
    if (!target) return null
    updateSessionState(target.sid, {
      nudged_at: nowIso(),
      last_nudge_tool_calls: target.s.tool_calls,
      seg_start: resetSegment(target.s),
    })
    return { sid: target.sid, text: buildNudgeText(target) }
  }

  function before(tool: string, args: any, callID: string, sid = ""): void {
    debugLog({ hook: "tool.execute.before", tool })
    if (!EDIT_TOOLS.has(tool)) return
    const targets = editTargets(tool, args)
    if (targets.length === 0) return
    if (!callID || !sid) throw new SisBlockError("Cannot verify skill edit without a session and call ID")
    for (const t of targets) {
      if (t.op === "delete" || t.op === "move_to") throw new SisBlockError("Split managed skill removals and moves from edits")
      checkTarget(t.path)
    }
    const key = JSON.stringify([sid, callID])
    if (pendingThisCall.has(key)) throw new SisBlockError("Duplicate pending skill edit")
    // Reserve each target before reading its old contents. All reservations are
    // nonblocking; a failed attempt releases the entire set in reverse order.
    const batch: Batch = { sid, targets: [], locks: [], gated: false }
    try {
      ensureDirs()
      const files = new Map<string, { existed: boolean; content?: string }>()
      for (const item of targets) {
        const earlier = files.get(item.path)
        if (earlier) {
          if (earlier.content !== undefined || item.content !== undefined) {
            throw new SisBlockError("Patch contains duplicate managed skill paths; split the edits", "duplicate_path")
          }
          continue
        }
        const existed = exists(item.path)
        if (item.op === "add" && existed) throw new SisBlockError("Cannot add a managed skill over an existing file", "exists")
        if (!existed && item.content === undefined) throw new SisBlockError("Cannot update a missing managed skill", "missing")
        files.set(item.path, { existed, content: item.content })
      }
      const additions: SkillFacts[] = []
      let addingLearned = false
      for (const file of Array.from(files.keys()).sort()) {
        const { existed, content } = files.get(file)!
        reserve(batch, `edit-${createHash("sha256").update(file).digest("hex")}.sqlite`)
        checkTarget(file)
        if (exists(file) !== existed) throw new SisBlockError("Skill edit raced with another creator; retry the edit", "race")
        const previous = existed ? fs.readFileSync(file, "utf8") : null
        // Only a known full write with identical inventory fields can safely
        // overlap a creation. A partial edit can change either field.
        if (content === undefined || inventoryChanged(previous, content)) batch.gated = true
        if (!existed && content !== undefined) {
          if (hasProvenanceMarker(content)) addingLearned = true
          else additions.push(factsFromText(skillNameFromPath(file)!, content, false))
        }
        batch.targets.push({ path: file, existed, backup: null })
      }
      if (addingLearned && batch.targets.some(target => target.existed)) {
        throw new SisBlockError("Cannot combine a new learned skill with existing skill updates; split the edits", "mixed")
      }
      if (batch.gated) reserve(batch, "new-skill-gate.sqlite")
      for (const target of batch.targets) {
        const file = target.path
        const { content } = files.get(file)!
        checkTarget(file)
        if (content !== undefined) {
          const candidate = precheckContent(file, content, additions, !target.existed)
          if (candidate?.provenance) additions.push(candidate)
        }
      }
      // A rejected preflight should not rotate backups of earlier siblings.
      for (const target of batch.targets) {
        const file = target.path
        checkTarget(file)
        if (fs.existsSync(file) !== target.existed) throw new SisBlockError("Skill edit raced with another creator; retry the edit", "race")
        if (target.existed) {
          target.backup = copyBackup(file)
          if (!target.backup) throw new SisBlockError("Cannot back up SKILL.md; edit refused")
        }
      }
      for (const target of batch.targets) {
        if (target.backup) rotateBackups(target.path, target.backup)
      }
      pendingThisCall.set(key, batch)
    } catch (err) {
      for (const { backup } of batch.targets) {
        if (!backup) continue
        try { fs.unlinkSync(backup) } catch { report(`Incomplete backup cleanup: ${backup}`) }
      }
      release(batch)
      if (err instanceof SisBlockError) throw err
      throw new SisBlockError("Cannot verify managed skill content or lock; edit refused", "unavailable")
    }
  }

  async function after(tool: string, args: any, callID: string, sid: string, result: { failed?: boolean } = {}): Promise<string | null> {
    const key = JSON.stringify([sid, callID])
    const batch = EDIT_TOOLS.has(tool) ? pendingThisCall.get(key) : undefined
    let anyLearnedOk = false
    if (batch) {
      pendingThisCall.delete(key)
      const errors: string[] = []
      try { anyLearnedOk = verifyBatch(batch, result.failed ? "failed" : "completed", errors) }
      finally { release(batch) }
      if (errors.length) return `${PLUGIN_ERROR_MARK} ${errors.join("\n")}`
    } else if (EDIT_TOOLS.has(tool) && editTargets(tool, args).length) {
      return `${PLUGIN_ERROR_MARK} Unverified SKILL.md edit: no matching before hook. Inspect the file before continuing.`
    }
    if (result.failed && EDIT_TOOLS.has(tool)) return null
    try {
      debugLog({ hook: "tool.execute.after", tool, sessionID: sid })
      // The correction check must not push a session towards a nudge.
      if (tool !== "report_skill_correction") {
        bumpCounters(sid, tool)
        if (!reviewStage.has(sid)) reviewStage.set(sid, "worked")
      }
      const c = counters[sid]
      if (c) updateSessionState(sid, { tool_calls: c.tool_calls, file_edits: c.file_edits })

      if (tool === "distill_skill" || tool === "curator_status") {
        if (tool === "distill_skill") {
          const st = getSessionState(sid)
          updateSessionState(sid, { seg_start: resetSegment(st), last_activity_quiet: true })
        } else {
          setQuiet(sid)
        }
      }

      // V1's skill tool takes `name`; V2's takes `id` (the skill's directory
      // name, the same key learned skills are stored under).
      const skillName = tool === "skill" ? (args?.name ?? args?.id) : undefined
      if (typeof skillName === "string" && skillName) {
        const learned = learnedSkillNames()
        const name = skillName
        if (BUNDLED_SKILLS.has(name)) {
          setQuiet(sid)
          if (name === "skill-distiller") {
            updateSessionState(sid, { seg_start: resetSegment(getSessionState(sid)) })
          }
        }
        if (learned.has(name)) {
          bumpUsage(name, "use")
          const state = getSessionState(sid)
          // Using a skill again reopens scoring; skills already scored are dropped.
          const open = state.outcome_recorded ? [] : state.skills_used
          updateSessionState(sid, {
            skills_used: open.includes(name) ? open : [...open, name],
            outcome_recorded: false,
          })
        }
      }

      if (tool === "read") {
        const fp = args?.filePath ?? args?.path
        if (typeof fp === "string") {
          const abs = path.resolve(baseDir, fp)
          const name = skillNameFromPath(abs)
          if (name && !getSessionState(sid).last_activity_quiet) bumpUsage(name, "view")
        }
      }

      if (EDIT_TOOLS.has(tool)) {
        updateSessionState(sid, { last_file_edit_ts: nowIso(), devlog_nudged_at: null })
      }

      if (anyLearnedOk) updateSessionState(sid, { seg_start: resetSegment(getSessionState(sid)) })
    } catch { report("Could not persist tool statistics") }
    return null
  }

  /** Records a correction the model saw, after checking the quote is the user's own words. */
  async function reportCorrection(args: any, sid: string): Promise<string> {
    const refuse = (reason: string, extra: Record<string, unknown> = {}): string =>
      JSON.stringify({ recorded: false, reason, ...extra })
    try {
      const pendingNow = (): string[] => loadNudge().sessions[sid]?.pending_review ?? []
      const pending = pendingNow()
      if (pending.length === 0) return refuse("No skill from the previous turn is awaiting review.")
      if (reviewStage.get(sid) === "late") return refuse("Too late in this turn: a correction is reported before other work. Carry on.")
      const skill = typeof args?.skill === "string" ? args.skill.trim() : ""
      if (skill && !pending.includes(skill)) return refuse("That skill is not awaiting review.", { candidates: pending })
      if (args?.about !== "previous_result" && args?.about !== "something_else") {
        return refuse("`about` must be \"previous_result\" or \"something_else\".")
      }
      if (args.about === "something_else") {
        // The model has judged the message: close the review, so that the text
        // patterns at idle do not overrule it.
        updateSessionState(sid, { pending_review: pending.filter((s) => skill && s !== skill) })
        return refuse("Only a correction of the previous turn's own result is recorded. Carry on with the user's request.")
      }
      const quote = stripQuotes(collapseSpace(typeof args?.quote === "string" ? args.quote : ""))
      if (quote.length < 2) return refuse("`quote` must hold at least 2 characters of the user's message.")

      let msgs: any
      try { msgs = await deps.readMessages(sid) } catch { msgs = null }
      if (!Array.isArray(msgs)) return refuse("Could not read the session messages; nothing was recorded.")
      const state = loadNudge().sessions[sid]
      const at = state?.scored_upto ? msgs.findIndex((m) => messageId(m) === state.scored_upto) : -1
      // Without the anchor only the latest user message is known to be new.
      const current = at >= 0 ? msgs.slice(at + 1).filter(isUserInput) : msgs.filter(isUserInput).slice(-1)
      if (!current.some((m) => userTexts(m).some((t) => collapseSpace(t).includes(quote)))) {
        return refuse("The quote is not in the user's current message. Copy the words from the user's message exactly.")
      }

      // Read again: another call may have recorded it while messages loaded.
      const still = pendingNow()
      const targets = still.filter((s) => !skill || s === skill)
      if (targets.length === 0) return refuse("Already recorded.")
      for (const target of targets) recordOutcome(target, sid, "fail", correctionSignal(quote))
      const open = Object.entries(loadNudge().sessions[sid]?.open_shell_failures ?? {})
        .filter(([name]) => !targets.includes(name))
      updateSessionState(sid, {
        pending_review: still.filter((s) => !targets.includes(s)),
        open_shell_failures: open.length === 0 ? null : Object.fromEntries(open),
      })
      return JSON.stringify({ recorded: true, skills: targets })
    } catch (e: any) {
      return refuse(`Could not record the correction: ${String(e?.message ?? e).slice(0, 120)}`)
    }
  }

  function endSession(sessionId: string): void {
    clearPending(sessionId)
    forgetHints(sessionId)
    delete counters[sessionId]
  }

  async function idle(sessionId: string): Promise<void> {
    clearPending(sessionId)
    forgetHints(sessionId)
    delete counters[sessionId]
    try {
      if (loadNudge().sessions[sessionId]?.last_activity_quiet) {
        updateSessionState(sessionId, { last_activity_quiet: false })
      }
      const work = () => {
        const state = getSessionState(sessionId)
        const used = state.outcome_recorded ? [] : (state.skills_used ?? [])
        const review = state.pending_review ?? []
        // Skills still failing only on shell commands, which a later pass can clear.
        const open = new Map(Object.entries(state.open_shell_failures ?? {})
          .map(([skill, failures]) => [skill, new Map(Object.entries(failures))]))
        return { state, used, review, open, none: used.length === 0 && review.length === 0 && open.size === 0 }
      }
      if (work().none) return
      let msgs: any[]
      // Unreadable messages: leave the state as is and score at a later idle.
      try { msgs = await deps.readMessages(sessionId) } catch { return }
      if (!Array.isArray(msgs)) return
      // Read the state only now: a report or another idle may have changed it
      // meanwhile. Nothing below awaits.
      const { state, used, review, open, none } = work()
      if (none) return
      const at = state.scored_upto ? msgs.findIndex((m) => messageId(m) === state.scored_upto) : -1
      const fresh = msgs.slice(at + 1)
      // Without the anchor the next turn cannot be located, so no review.
      const correction = at >= 0 && review.length > 0 ? openingCorrection(fresh) : null
      if (correction !== null) {
        for (const skill of review) {
          recordOutcome(skill, sessionId, "fail", correctionSignal(correction))
          open.delete(skill)
        }
      }
      const { shell } = normalizeTranscript(fresh)
      for (const [skill, failures] of open) {
        for (const [key, signal] of failures) {
          if (shell.get(key) !== null) continue
          failures.delete(key)
          retractShellFailure(skill, sessionId, signal, failures.size === 0)
        }
        if (failures.size === 0) open.delete(skill)
      }
      for (const skill of used) {
        const scored = normalizeTranscript(sinceSkillCall(fresh, skill))
        const failed = [...scored.shell].filter((e): e is [string, string] => e[1] !== null)
        if (scored.otherSignal) {
          recordOutcome(skill, sessionId, "fail", scored.otherSignal)
          open.delete(skill)
        } else if (failed.length === 0) {
          recordOutcome(skill, sessionId, "ok")
        } else {
          // A fail with nothing open came from something else and is final.
          const final = !open.has(skill) && loadOutcomes().skills[skill]?.sessions[sessionId] === "fail"
          const failures = open.get(skill) ?? new Map<string, string>()
          for (const [key, signal] of failed) {
            if (failures.has(key)) continue
            recordOutcome(skill, sessionId, "fail", signal)
            failures.set(key, signal)
          }
          if (!final) open.set(skill, failures)
        }
      }
      updateSessionState(sessionId, {
        outcome_recorded: true,
        skills_used: [],
        // An idle without new user input (repeated idle events, background
        // notices) is still the same turn: keep waiting for the reply.
        pending_review: fresh.some(isUserInput) ? used : [...new Set([...review, ...used])],
        scored_upto: messageId(msgs[msgs.length - 1]),
        open_shell_failures: open.size === 0
          ? null
          : Object.fromEntries([...open].map(([skill, failures]) => [skill, Object.fromEntries(failures)])),
      })
    } catch { /* best-effort */ }
  }

  async function distillSkill(args: any, sid: string): Promise<string> {
    const learned = learnedSkillNames()
    const existing = Array.from(learned).sort()
    const transcriptHint = `This session's transcript can be read via session_read/session_messages using sessionID ${sid ?? "(unknown)"}.`
    let inv: SkillFacts[] = []
    let unavailable = false
    try { inv = inventory() } catch { unavailable = true }
    let neighbours: unknown[] = []
    let neighboursNote: string | null = null
    try {
      if (!sid) throw new Error("no sessionID")
      const msgs = await deps.readMessages(sid)
      const text = normalizeTranscript(msgs.slice(-30)).texts.join("\n")
      if (!text) neighboursNote = "no text in the last 30 messages"
      else neighbours = relevantToText(text, inv, 15).map((f) => ({
        name: f.name, description: f.description, use_count: f.useCount ?? 0, learned: f.provenance,
      }))
    } catch (e: any) {
      neighboursNote = `could not read session messages: ${String(e?.message ?? e).slice(0, 120)}`
    }
    return JSON.stringify({
      distilled_skill_directory: SKILLS_DIR,
      existing_learned_skills: existing,
      existing_count: existing.length,
      neighbours,
      ...(neighboursNote ? { neighbours_note: neighboursNote } : {}),
      ...(unavailable ? { error: "inventory_unavailable", neighbours_note: "Check unreadable skill entries before retrying." } : {}),
      library: { learned: unavailable ? null : learnedCount(inv), max: MAX_LEARNED },
      caps: { new_description_chars: DESC_CAP_NEW, new_body_chars: BODY_CAP_NEW },
      procedure: DISTILL_PROCEDURE,
      transcript_hint: transcriptHint,
      user_hint: args?.context ?? null,
      note: "Writing nothing is the default. If nothing meets the bar, write nothing and tell the user why in one line.",
    }, null, 2)
  }

  function curatorStatus(): string {
    const learned = learnedSkillNames()
    forgetMissingUsage(learned)
    const data = loadUsage()
    const now = Date.now()
    const rows: any[] = []
    const forCandidates: { name: string; rec: Partial<UsageRecord> }[] = []
    for (const name of Array.from(learned).sort()) {
      const stored = data[name] as UsageRecord | undefined
      const rec: UsageRecord = stored && typeof stored === "object" && "use_count" in stored
        ? stored
        : { ...emptyUsageRecord(), created_by: seedCreatedBy(name) }
      forCandidates.push({ name, rec })
      rows.push({
        name, state: rec.state ?? "active", use: rec.use_count ?? 0, view: rec.view_count ?? 0,
        patch: rec.patch_count ?? 0, created_by: rec.created_by ?? "user",
        idle_days: idleDays(rec, now), pinned: !!rec.pinned,
      })
    }
    const cands = curatorCandidates(forCandidates, now)
    const cur = loadCurator()
    const stamp = nowIso().replace(/[-:]/g, "")
    return JSON.stringify({
      total_learned: learned.size,
      curator_last_run: cur.last_run,
      curator_run_count: cur.run_count,
      skills: rows,
      stale_candidates: cands.filter((c) => c.action === "stale"),
      archive_candidates: cands.filter((c) => c.action === "archive"),
      archive_dir: ARCHIVE_DIR,
      backup_dir: BACKUP_DIR,
      hint: rows.length === 0
        ? "No learned skills yet. Run `distill_skill` after complex work to create one."
        : cands.some((c) => c.action === "archive")
          ? `Show the archive candidates to the user. Only after the user confirms, move each skill folder to ${ARCHIVE_DIR}/<name> ` +
            `(if that name exists there, use <name>.${stamp}) — move, never delete. Stale candidates only need a look: patch or keep.`
          : "No archive candidates. Stale candidates (if any) only need a look: patch or keep.",
    }, null, 2)
  }

  function optimizeSkill(args: any): string {
    const target = (args?.name ?? "").trim()
    forgetEvolutionHint(target)
    if (!target) return JSON.stringify({ error: "missing_skill_name", hint: "Call `evolution_status` first to pick the top candidate, then re-invoke with its name." })
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(target)) {
      return JSON.stringify({ error: "invalid_skill_name", hint: `Skill name must match /^[a-z0-9][a-z0-9-]*$/i — got "${target.slice(0, 64)}"` })
    }
    const skillPath = path.join(SKILLS_DIR, target, "SKILL.md")
    const resolved = path.resolve(skillPath)
    if (!resolved.startsWith(SKILLS_DIR + path.sep)) return JSON.stringify({ error: "path traversal blocked" })
    if (!fs.existsSync(skillPath)) return JSON.stringify({ error: `Skill not found: ${skillPath}` })
    try {
      const realRoot = fs.realpathSync(SKILLS_DIR)
      const realFile = fs.realpathSync(skillPath)
      if (!realFile.startsWith(realRoot + path.sep)) return JSON.stringify({ error: "path traversal blocked" })
    } catch {
      return JSON.stringify({ error: `Skill not found: ${skillPath}` })
    }
    const outcomes = loadOutcomes()
    const outcome = outcomes.skills[target]
    const usage = (loadUsage()[target] as UsageRecord) ?? null
    return JSON.stringify({
      target, skill_path: skillPath, current_skill: fs.readFileSync(skillPath, "utf-8"),
      outcome_stats: outcome
        ? { ok: outcome.ok, fail: outcome.fail, last_outcome_at: outcome.last_outcome_at, fail_signals: outcome.fail_signals }
        : { ok: 0, fail: 0, last_outcome_at: null, fail_signals: [] },
      usage_stats: usage ? { use: usage.use_count, view: usage.view_count, patch: usage.patch_count, state: usage.state } : null,
      procedure: GEPA_PROCEDURE.join("\n"),
      post_apply_reminder: "After the user approves and you apply the Edit, call `mark_skill_optimized` with this skill's name.",
    }, null, 2)
  }

  function evolutionStatus(): string {
    const usage = loadUsage()
    const outcomes = loadOutcomes()
    const learned = learnedSkillNames()
    const rows: any[] = []
    for (const name of Array.from(learned).sort()) {
      const u = (usage[name] as UsageRecord) ?? emptyUsageRecord()
      const o = outcomes.skills[name] ?? { ok: 0, fail: 0, fail_signals: [] }
      const total = o.ok + o.fail
      const failRate = total > 0 ? o.fail / total : 0
      const smoothed = (o.fail + 1) / (total + 2)
      const priority = u.use_count * smoothed
      const optimized = outcomes._meta.optimized_at[name] ?? null
      rows.push({
        name, use: u.use_count, ok: o.ok, fail: o.fail,
        fail_pct: total > 0 ? Math.round(failRate * 100) : null,
        priority: Math.round(priority * 100) / 100, optimized_at: optimized,
      })
    }
    rows.sort((a, b) => b.priority - a.priority)
    return JSON.stringify({
      total_skills: learned.size,
      ranking: rows,
      top_candidate: rows[0]?.priority > 0 && (rows[0]?.fail ?? 0) > 0
        ? { name: rows[0].name, reason: `use=${rows[0].use}, fail=${rows[0].fail}/${rows[0].ok + rows[0].fail}` }
        : null,
      hint: rows.length === 0 || rows.every((r) => r.use === 0)
        ? "No skills have been used yet. Outcomes accumulate as learned skills get used and sessions go idle."
        : "If top_candidate is set, consider calling `optimize_skill` with its name.",
    }, null, 2)
  }

  function markSkillOptimized(args: any): string {
    const name = (args?.name ?? "").trim()
    if (!name) return JSON.stringify({ error: "missing name" })
    markOptimized(name)
    forgetEvolutionHint(name)
    return JSON.stringify({ ok: true, skill: name, optimized_at: nowIso() })
  }

  return {
    advisory, takeNudge, before, after, clearPending, idle, endSession, forgetHints, reportCorrection,
    distillSkill, curatorStatus, optimizeSkill, evolutionStatus, markSkillOptimized,
  }
}

export function countLearnedSkills(): number {
  let n = 0
  try {
    for (const entry of fs.readdirSync(SKILLS_DIR)) {
      if (entry.startsWith(".") || entry.startsWith("_")) continue
      const fp = path.join(SKILLS_DIR, entry, "SKILL.md")
      try {
        const head = fs.readFileSync(fp, "utf-8").slice(0, 2048)
        if (head.includes(PROVENANCE_KEY)) n++
      } catch { /* skip */ }
    }
  } catch { /* dir missing */ }
  return n
}
