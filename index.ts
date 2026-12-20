/**
 * self-improving-skills — opencode port of the Hermes-style self-improvement loop.
 *
 * Originally a Claude Code plugin (UniM0cha/claude-self-improving-skills) +
 * companion skill-evolution (okdk7788/skill-evolution). Ported to opencode's
 * TS plugin model with the same 4-stage loop:
 *
 *   1. TRIGGER   — two channels: `experimental.chat.messages.transform`
 *                  appends a synthetic LAST user message when the session has
 *                  done substantial work not yet distilled (high-visibility —
 *                  the agent must respond to it in-turn); and an evergreen
 *                  advisory in `experimental.chat.system.transform` keeps the
 *                  loop active every turn. (opencode has no Stop hook, so the
 *                  Claude Code nudge was re-routed to message injection.)
 *   2. REVIEW    — the `skill-distiller` skill (sibling SKILL.md) holds the
 *                  decision procedure. The agent invokes it via the `skill`
 *                  tool when the advisory fires or the user asks.
 *   3. STORE     — writes go to `~/.config/opencode/skills/<name>/SKILL.md`.
 *                  `tool.execute.before` backs up the prior file; `.after`
 *                  validates frontmatter and rolls back on corruption.
 *   4. DISCOVER  — opencode rescans the skills dir at session start; new
 *                  skills appear automatically next session.
 *
 * Plus the GEPA-style evolution axis from skill-evolution:
 *   5. MEASURE   — `session.idle` records outcome (success/failure proxy) per
 *                  learned skill used this session, into skill_outcomes.json.
 *   6. EVOLVE    — `optimize_skill` tool + `optimize-skill` skill run a
 *                  reflective rewrite→judge→pareto→diff loop, human-gated.
 *
 * Config (env vars):
 *   SIS_DISTILL_THRESHOLD   tool calls since the last nudge/distillation (default 40)
 *   SIS_MIN_FILE_EDITS      file edits in the same segment (default 3)
 *   SIS_DISTILL_READONLY_THRESHOLD  tool calls in a segment with 0 edits (default 80, 0 = off)
 *   SIS_MAX_LEARNED_SKILLS  learned-skill cap for new skills (default 100)
 *   SIS_CURATE_MIN_SKILLS   learned-skill count for curation hint (default 8)
 *   SIS_CURATE_INTERVAL_DAYS  days between auto-curator hints (default 7)
 *   SIS_DEBUG=1             append a per-call debug log (off by default)
 *
 * Pure logic lives in core.ts / similarity.ts; this file only wires it to
 * opencode and the real state paths.
 */

import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import * as path from "path"
import * as os from "os"
import * as fs from "fs"
import {
  PROVENANCE_KEY,
  BUNDLED_SKILLS,
  SisBlockError,
  isSkillPath,
  skillNameFromPath,
  parsePatchTargets,
  validateSkillText,
  hasProvenanceMarker,
  gateNewSkill,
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
  DESC_CAP_NEW,
  BODY_CAP_NEW,
  type UsageRecord,
  type SessionState,
  type NudgeConfig,
} from "./core.ts"
import { factsFromText, learnedCount, relevantToText, type SkillFacts } from "./similarity.ts"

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
export const EDIT_TOOLS = new Set(["write", "edit", "apply_patch"])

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
    try { fs.mkdirSync(d, { recursive: true }) } catch { /* exists */ }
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
    fd = fs.openSync(tmp, "w")
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf-8")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmp, file)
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
    // One session = one outcome. Re-evaluation overwrites.
    const prev = rec.sessions[sessionId]
    if (prev !== result) {
      if (prev === "ok") rec.ok = Math.max(0, rec.ok - 1)
      if (prev === "fail") rec.fail = Math.max(0, rec.fail - 1)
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

export function pickEvolutionCandidate(): string | null {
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
    return (
      `[진화 후보] '${best.name}' 스킬 — use=${best.use}, fail=${best.fail}/${best.use}. ` +
      "사용자가 자진해서 묻기 전에 능동적으로 `optimize_skill(name=\"" + best.name + "\")` 툴을 호출해 " +
      "GEPA식 개선 절차(실패 트레이스 수집 → 후보 변형 → 판정 → diff 제안)를 시작하세요. " +
      "단, 적용은 반드시 사용자 승인 후 (human-gated)."
    )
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

export function backupSkill(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const name = skillNameFromPath(filePath) || "unknown"
    const stamp = new Date().toISOString().replace(/[:.]/g, "")
    const dest = path.join(BACKUP_DIR, `${name}.${stamp}.SKILL.md`)
    fs.copyFileSync(filePath, dest)
    const prefix = `${name}.`
    const all = fs.readdirSync(BACKUP_DIR)
      .filter((f: string) => f.startsWith(prefix) && f.endsWith(".SKILL.md"))
      .sort()
    while (all.length > 10) {
      const old = all.shift()
      if (old) try { fs.unlinkSync(path.join(BACKUP_DIR, old)) } catch { /* noop */ }
    }
    return dest
  } catch { /* best-effort */ return null }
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
      const text = readText(path.join(SKILLS_DIR, entry, "SKILL.md"))
      if (text === null) continue
      const rec = usage[entry] as UsageRecord | undefined
      out.push(factsFromText(entry, text, hasProvenanceMarker(text), rec?.use_count ?? 0, !!rec?.pinned))
    }
  } catch { /* dir missing */ }
  return out
}

/**
 * Checks for content about to be written to `file` (before-hook for write /
 * apply_patch Add / edit-create). Throws SisBlockError; nothing is written yet.
 */
export function precheckContent(file: string, content: string): void {
  const existed = fs.existsSync(file)
  const name = skillNameFromPath(file) ?? "unknown"
  const prev = existed ? readText(file) : null
  const v = validateSkillText(content, { isNew: !existed, previousText: prev })
  if (!v.ok) {
    throw new SisBlockError(
      `[self-improving-skills] SKILL.md가 규칙에 맞지 않아 쓰지 않았습니다: ${v.error}. ` +
      `고쳐서 다시 쓰세요 (새 스킬: description ${DESC_CAP_NEW}자·본문 ${BODY_CAP_NEW}자 이하, 긴 내용은 references/ 로).`
    )
  }
  if (existed) return
  const gate = gateNewSkill(name, content, inventory(), MAX_LEARNED)
  if (!gate) return
  let kept = ""
  try { kept = saveCandidate(CANDIDATES_DIR, name, content) } catch { /* keep going */ }
  const keptNote = kept ? ` 작성하려던 내용은 ${kept} 에 보관했습니다.` : ""
  if (gate.kind === "duplicate") {
    throw new SisBlockError(
      `[self-improving-skills] 비슷한 기존 스킬 '${gate.of}' 가 있어 새 스킬 '${name}' 을 만들지 않았습니다 ` +
      `(${gate.reason} 유사도 ${gate.score}). 그 스킬(${path.join(SKILLS_DIR, gate.of, "SKILL.md")})을 patch 하세요. ` +
      `이름을 바꿔 다시 만들지 마세요.${keptNote}`
    )
  }
  throw new SisBlockError(
    `[self-improving-skills] 학습 스킬이 이미 ${gate.count}개로 상한(${gate.max})에 닿아 새 스킬 '${name}' 을 만들지 않았습니다. ` +
    `기존 스킬을 patch 하거나 사용자에게 후보로 알리세요.${keptNote}`
  )
}

// ────────────────────────────────────────────────────────────────────────────
// Outcome detection — does the message stream signal failure?
// ────────────────────────────────────────────────────────────────────────────

export const CORRECTION_PATTERNS = [
  /\b(아니야|아닙니다|틀렸|틀린|잘못|다시\s*해|다시\s*해줘|그거\s*아니|그건\s*아니|아니라|고쳐|수정해)\b/,
  /\b(no|wrong|incorrect|not\s+that|that'?s?\s+wrong|try\s+again|do\s+it\s+again|fix\s+this|that'?s?\s+not\s+right)\b/i,
  /\b(still\s+broken|still\s+failing|still\s+doesn'?t\s+work|여전히\s+안|아직\s+안)\b/i,
]

export function looksLikeCorrection(text: string): boolean {
  if (!text || text.length > 5000) return false
  return CORRECTION_PATTERNS.some(re => re.test(text))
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
// Plugin export
// ────────────────────────────────────────────────────────────────────────────

export const SelfImprovingSkills: Plugin = async ({ client, directory }) => {
  ensureDirs()
  const baseDir = directory || process.cwd()

  // In-memory per-session counters (also persisted in nudge_state.json)
  const counters: Record<string, { tool_calls: number; file_edits: number }> = {}
  // Per-call record of SKILL.md targets: did the file exist before, and its backup
  type Pending = { path: string; op: string; existed: boolean | undefined; backup: string | null }
  const pendingThisCall: Record<string, Pending[]> = {}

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
      counters[sessionId] = {
        tool_calls: persisted.tool_calls,
        file_edits: persisted.file_edits,
      }
    }
    counters[sessionId].tool_calls++
    if (EDIT_TOOLS.has(tool)) {
      counters[sessionId].file_edits++
    }
  }

  /** SKILL.md targets named by an edit-type tool call (absolute paths). */
  function editTargets(tool: string, args: any): { path: string; op: string; content?: string }[] {
    if (!args) return []
    let list: { path: string; op: string; content?: string }[] = []
    if (tool === "apply_patch") {
      list = parsePatchTargets(String(args.patchText ?? args.patch ?? ""), baseDir)
    } else {
      const fp = args.filePath ?? args.file_path
      if (typeof fp !== "string" || !fp) return []
      const abs = path.resolve(baseDir, fp)
      if (tool === "write") {
        list = [{ path: abs, op: "write", content: typeof args.content === "string" ? args.content : undefined }]
      } else {
        // edit with an empty oldString creates the file from newString
        const create = args.oldString === "" && typeof args.newString === "string"
        list = [{ path: abs, op: "update", content: create ? args.newString : undefined }]
      }
    }
    return list.filter((t) => isSkillPath(t.path))
  }

  function setQuiet(sid: string): void {
    updateSessionState(sid, { last_activity_quiet: true })
  }

  /** Validates one target; returns an error message (after rollback) or null. Never throws. */
  async function validateAfter(p: Pending): Promise<string | null> {
    if (!fs.existsSync(p.path)) return null // deleted, or moved away by apply_patch
    const text = readText(p.path)
    const name = skillNameFromPath(p.path)
    const prev = p.backup ? readText(p.backup) : null
    const v = text === null ? { ok: false, error: "unreadable" } : validateSkillText(text, { isNew: p.existed === false, previousText: prev })
    if (!v.ok) {
      const outcome = rollbackSkill(p.path, p.backup, p.existed, CANDIDATES_DIR, BACKUP_DIR)
      try {
        await client.app.log({
          body: {
            service: "self-improving-skills",
            level: "error",
            message: `Rollback (${outcome}) for ${name ?? "skill"}: ${v.error}`,
          },
        })
      } catch { /* logging best-effort */ }
      const where = outcome === "moved-to-candidates"
        ? `The new file was moved to ${CANDIDATES_DIR} (nothing deleted, no older skill restored). `
        : ""
      return (
        `[self-improving-skills] SKILL.md validation failed for ${name ?? p.path} (${v.error}). ` +
        `Rollback outcome: ${outcome}. ${where}` +
        `Fix the content (new skill: description <=${DESC_CAP_NEW} chars, body <=${BODY_CAP_NEW} chars — move detail to references/) and try again.`
      )
    }
    if (text !== null && name) {
      const distilled = /origin\s*:\s*distilled/.test(text.slice(0, 2048))
      bumpUsage(name, "patch", { distilled })
      forgetMissingUsage(learnedSkillNames())
    }
    return null
  }

  return {
    // ── Inject advisory context into every chat turn ──────────────────────
    // This is the opencode analogue of Claude Code's SessionStart + Stop hook:
    // it runs on every LLM call so the agent always sees current loop state.
    "experimental.chat.system.transform": async (_input, output) => {
      try {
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
        if (learned > 0) {
          lines.push(`현재 학습된 스킬 ${learned}개가 ~/.config/opencode/skills 에 누적되어 있습니다.`)
        }

        // Curation hint (time-based, event-gated like the upstream plugin)
        const cur = loadCurator()
        if (cur.last_run === null) {
          // first tick — seed the clock, defer
          saveCurator({ ...cur, last_run: nowIso() })
        } else if (learned >= CURATE_MIN_SKILLS) {
          const ageDays = (Date.now() - Date.parse(cur.last_run)) / 86_400_000
          if (ageDays >= CURATE_INTERVAL_DAYS) {
            lines.push(
              `[큐레이터] 마지막 정리 후 ${Math.floor(ageDays)}일 경과 — ` +
              "`curator_status` 도구로 stale/archive 후보를 확인하고, 사용자 확인을 받은 뒤 " +
              "후보 스킬 폴더를 ~/.config/opencode/self-improve/archive/ 로 옮기세요."
            )
          }
        }

        // Pending nudge is delivered via experimental.chat.messages.transform
        // (synthetic last message, far more visible than a system-prompt line).
        const sessions = loadNudge().sessions
        const currentSid = resolveSessionId(_input)

        // DEVLOG staleness check: if ≥3 file edits this session and DEVLOG.md
        // hasn't been touched since the last edit, nudge the agent to update it.
        if (currentSid) {
          const my = sessions[currentSid]
          if (my && my.file_edits >= 3 && my.last_file_edit_ts && !my.devlog_nudged_at) {
            try {
              const devlogPath = path.join(process.cwd(), "DEVLOG.md")
              if (fs.existsSync(devlogPath)) {
                const devlogMtime = fs.statSync(devlogPath).mtimeMs
                if (devlogMtime < Date.parse(my.last_file_edit_ts)) {
                  lines.push(
                    `[DEVLOG 알림] 이번 세션에서 파일 편집 ${my.file_edits}회 수행했지만 DEVLOG.md가 업데이트되지 않았습니다. ` +
                    "AGENTS.md 규칙에 따라 작업 세션 마무리 시 DEVLOG.md에 항목을 추가하세요 " +
                    "(날짜 / 무엇을 / 왜 이 방식 / 한계·개선 후보)."
                  )
                  updateSessionState(currentSid, { devlog_nudged_at: nowIso() })
                }
              }
            } catch { /* best-effort */ }
          }
        }

        const evoHint = pickEvolutionCandidate()
        if (evoHint) {
          lines.push(evoHint)
        }

        output.system.push(lines.join("\n\n"))
      } catch {
        // Advisory is best-effort — never break the chat
      }
    },

    // ── High-visibility nudge: synthetic LAST user message ────────────────
    // The agent sees this as the final message of the context — same shape as
    // opencode's own system-reminders — and must acknowledge it in-turn.
    "experimental.chat.messages.transform": async (_input, output) => {
      try {
        if (output.messages.length === 0) return
        const target = pickNudgeTarget(loadNudge().sessions, null, NUDGE_CFG, Date.now())
        if (!target) return
        const last = output.messages[output.messages.length - 1]
        const sid = target.sid
        const mid = `sis-nudge-${Date.now()}`
        output.messages.push({
          info: {
            id: mid,
            sessionID: sid,
            role: "user",
            time: { created: Date.now() },
            agent: last.info.role === "user" ? last.info.agent : "build",
            model:
              last.info.role === "user"
                ? last.info.model
                : { providerID: "sis", modelID: "nudge" },
          },
          parts: [
            {
              id: `${mid}-part`,
              sessionID: sid,
              messageID: mid,
              type: "text",
              text: buildNudgeText(target),
              synthetic: true,
            },
          ],
        })
        // A nudge starts a new segment: the next one needs fresh work.
        updateSessionState(sid, {
          nudged_at: nowIso(),
          last_nudge_tool_calls: target.s.tool_calls,
          seg_start: resetSegment(target.s),
        })
      } catch {
        // best-effort — never break the chat
      }
    },

    // ── Pre-check + backup before SKILL.md edits ──────────────────────────
    // Intentional blocks are SisBlockError (rethrown); every other error is swallowed.
    "tool.execute.before": async (input, output) => {
      try {
        debugLog({ hook: "tool.execute.before", tool: input.tool, output_args_keys: output?.args ? Object.keys(output.args) : null })
        if (!EDIT_TOOLS.has(input.tool)) return
        // In the before-hook the SDK passes args via OUTPUT (mutable), not
        // input — reading input.args silently yields undefined and skips the
        // backup entirely (2026-08-17 data-loss root cause).
        const args = output?.args ?? (input as any).args
        const targets = editTargets(input.tool, args)
        if (targets.length === 0) return
        // Refuse bad content before anything is written (throw = tool does not run).
        for (const t of targets) {
          if (t.content !== undefined) precheckContent(t.path, t.content)
        }
        pendingThisCall[input.callID] = targets.map((t) => {
          const existed = fs.existsSync(t.path)
          return { path: t.path, op: t.op, existed, backup: existed ? backupSkill(t.path) : null }
        })
      } catch (e) {
        if (e instanceof SisBlockError) throw e
        // best-effort — never block the tool on internal errors
      }
    },

    // ── Validate after SKILL.md edits + count all tool calls ──────────────
    "tool.execute.after": async (input, _output) => {
      try {
        debugLog({ hook: "tool.execute.after", tool: input.tool, sessionID: (input as any)?.sessionID })

        // opencode 1.17+ sometimes passes undefined/truncated sessionID;
        // resolveSessionId (module-scope helper) handles multiple sources.
        const sid = resolveSessionId(input)

        bumpCounters(sid, input.tool)
        const c = counters[sid]
        if (c) {
          updateSessionState(sid, {
            tool_calls: c.tool_calls,
            file_edits: c.file_edits,
          })
        }

        // The distiller / curator working on the library is maintenance, not
        // use: stop counting skill reads until the next idle. distill_skill
        // also starts a new nudge segment.
        if (input.tool === "distill_skill" || input.tool === "curator_status") {
          if (input.tool === "distill_skill") {
            const st = getSessionState(sid)
            updateSessionState(sid, { seg_start: resetSegment(st), last_activity_quiet: true })
          } else {
            setQuiet(sid)
          }
        }

        if (input.tool === "skill" && typeof input.args?.name === "string") {
          const learned = learnedSkillNames()
          const name = input.args.name
          if (BUNDLED_SKILLS.has(name)) {
            setQuiet(sid)
            if (name === "skill-distiller") {
              updateSessionState(sid, { seg_start: resetSegment(getSessionState(sid)) })
            }
          }
          if (learned.has(name)) {
            bumpUsage(name, "use")
            const state = getSessionState(sid)
            if (!state.skills_used.includes(name)) {
              updateSessionState(sid, {
                skills_used: [...state.skills_used, name],
                outcome_recorded: false,
              })
            }
          }
        }

        // Opening a SKILL.md with `read` counts as a view (edits do not).
        if (input.tool === "read") {
          const fp = input.args?.filePath
          if (typeof fp === "string") {
            const abs = path.resolve(baseDir, fp)
            const name = skillNameFromPath(abs)
            if (name && !getSessionState(sid).last_activity_quiet) bumpUsage(name, "view")
          }
        }

        if (EDIT_TOOLS.has(input.tool)) {
          updateSessionState(sid, { last_file_edit_ts: nowIso(), devlog_nudged_at: null })
        }

        // Validate SKILL.md targets after edit/write/apply_patch
        if (EDIT_TOOLS.has(input.tool)) {
          const pend = pendingThisCall[input.callID]
          // No record = the before hook did not run; treat the files as existing.
          const list: Pending[] = pend ?? editTargets(input.tool, input.args).map((t) => ({
            path: t.path, op: t.op, existed: undefined, backup: null,
          }))
          let anyLearnedOk = false
          const errors: string[] = []
          for (const p of list) {
            let err: string | null = null
            try {
              err = await validateAfter(p)
              if (err) errors.push(err)
            } catch { /* internal error on one target must not skip the others */ }
            const text = !err && fs.existsSync(p.path) ? readText(p.path) : null
            if (text !== null && hasProvenanceMarker(text)) anyLearnedOk = true
          }
          if (anyLearnedOk) {
            updateSessionState(sid, { seg_start: resetSegment(getSessionState(sid)) })
          }
          if (errors.length > 0) throw new SisBlockError(errors.join("\n"))
        }
      } catch (e) {
        if (e instanceof SisBlockError) throw e
        // best-effort — internal errors never surface to the agent
      } finally {
        delete pendingThisCall[input.callID]
      }
    },

    // ── Session idle: record outcomes for skills used this session ────────
    event: async ({ event }) => {
      // Resolve session ID from multiple plausible payload shapes — opencode
      // event properties vary across versions and we never want sessionId to
      // be undefined (which would create a bogus "undefined" key in
      // nudge_state.json and silently break outcome tracking).
      const sessionId = resolveEventSessionId(event)
      // Cast event.type to string — opencode's strict event type union does
      // not currently include "session.end", but it can fire at runtime and
      // we use it as a cleanup trigger for in-memory per-session state.
      const eventType = event.type as string
      if (eventType === "session.idle" || eventType === "session.end") {
        // Free per-session in-memory state to prevent unbounded growth of
        // counters / pendingThisCall over the plugin's lifetime.
        if (sessionId) {
          delete counters[sessionId]
        }
        if (eventType === "session.end") return
      }
      if (eventType !== "session.idle") return
      if (!sessionId || typeof sessionId !== "string") return
      try {
        // Reads are counted as views again from the next turn on.
        if (loadNudge().sessions[sessionId]?.last_activity_quiet) {
          updateSessionState(sessionId, { last_activity_quiet: false })
        }
        const state = getSessionState(sessionId)
        if (state.outcome_recorded) return
        const used = state.skills_used ?? []
        if (used.length === 0) {
          // Do NOT set outcome_recorded here. session.idle fires every turn,
          // not just at session end. If we burn the flag now, future skill
          // uses in this session will never be recorded — which permanently
          // disables the GEPA evolution loop. Just return and try again on
          // the next idle.
          return
        }
        let failureSignal: string | null = null
        try {
          const resp: any = await (client as any).session.messages({ path: { id: sessionId }, query: { limit: 30 } })
          const msgs = (resp?.data ?? resp ?? []) as Array<{ info: any; parts: any[] }>
          const recent = msgs.flatMap(m => (m?.parts ?? [])).slice(-30)
          for (const p of recent) {
            const t = p?.type
            if (t === "tool") {
              const err = p?.error || p?.metadata?.error
              if (err) { failureSignal = `tool_error: ${String(err).slice(0, 200)}`; break }
              if (p?.state === "error") { failureSignal = "tool_state_error"; break }
            } else if (t === "text") {
              const txt = p?.text ?? ""
              if (looksLikeCorrection(txt)) { failureSignal = "user_correction"; break }
            }
          }
        } catch { /* reading messages is best-effort */ }

        const result: "ok" | "fail" = failureSignal ? "fail" : "ok"
        for (const skill of used) {
          recordOutcome(skill, sessionId, result, failureSignal ?? undefined)
        }
        updateSessionState(sessionId, { outcome_recorded: true })
      } catch {
        // best-effort — never crash the event handler
      }
    },

    // ── Custom tools ───────────────────────────────────────────────────────
    tool: {
      // Trigger distillation: returns the procedure for the agent to follow
      distill_skill: tool({
        description:
          "Trigger the self-improvement loop: distill reusable techniques from the current session into a learned skill. " +
          "Returns the decision procedure (patch vs create, anti-patterns, SKILL.md format). " +
          "Call this after complex work, debugging wins, or new technique discoveries — OR when the system advisory tells you the work warrants distillation. " +
          "Never use for one-off tasks (specific PR, specific bug, environment-specific workaround).",
        args: {
          context: tool.schema.string().describe(
            "Optional: free-text hint about what technique to focus on, or which existing skill to update."
          ),
        },
        async execute(args, context) {
          const learned = learnedSkillNames()
          const existing = Array.from(learned).sort()
          const sid = context.sessionID
          const transcriptHint = `This session's transcript can be read via session_read/session_messages using sessionID ${sid ?? "(unknown)"}.`
          const inv = inventory()
          // Neighbours: learned skills whose name/description tokens show up in the recent conversation.
          let neighbours: unknown[] = []
          let neighboursNote: string | null = null
          try {
            if (!sid) throw new Error("no sessionID")
            const resp: any = await (client as any).session.messages({ path: { id: sid }, query: { limit: 30 } })
            const msgs = (resp?.data ?? resp ?? []) as Array<{ parts?: any[] }>
            const text = msgs
              .flatMap((m) => m?.parts ?? [])
              .filter((p) => p?.type === "text" && typeof p?.text === "string")
              .map((p) => p.text as string)
              .join("\n")
            if (!text) {
              neighboursNote = "no text in the last 30 messages"
            } else {
              neighbours = relevantToText(text, inv, 15).map((f) => ({
                name: f.name,
                description: f.description,
                use_count: f.useCount ?? 0,
                learned: f.provenance,
              }))
            }
          } catch (e: any) {
            neighboursNote = `could not read session messages: ${String(e?.message ?? e).slice(0, 120)}`
          }
          return {
            output: JSON.stringify({
              distilled_skill_directory: SKILLS_DIR,
              existing_learned_skills: existing,
              existing_count: existing.length,
              neighbours,
              ...(neighboursNote ? { neighbours_note: neighboursNote } : {}),
              library: { learned: learnedCount(inv), max: MAX_LEARNED },
              caps: { new_description_chars: DESC_CAP_NEW, new_body_chars: BODY_CAP_NEW },
              procedure: DISTILL_PROCEDURE,
              transcript_hint: transcriptHint,
              user_hint: args.context ?? null,
              note: "Writing nothing is the default. If nothing meets the bar, write nothing and tell the user why in one line.",
            }, null, 2),
          }
        },
      }),

      curator_status: tool({
        description:
          "Show the state of the learned-skill library: usage counts, idle days, and stale/archive candidates " +
          "(30/45 days idle; 60/90 if used 3+ times; user-authored, pinned and bundled skills excluded). " +
          "Archiving is done by moving the skill folder to the archive folder after the user confirms.",
        args: {},
        async execute() {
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
              name,
              state: rec.state ?? "active",
              use: rec.use_count ?? 0,
              view: rec.view_count ?? 0,
              patch: rec.patch_count ?? 0,
              created_by: rec.created_by ?? "user",
              idle_days: idleDays(rec, now),
              pinned: !!rec.pinned,
            })
          }
          const cands = curatorCandidates(forCandidates, now)
          const cur = loadCurator()
          const stamp = nowIso().replace(/[-:]/g, "")
          return {
            output: JSON.stringify({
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
            }, null, 2),
          }
        },
      }),

      optimize_skill: tool({
        description:
          "GEPA-style skill evolution: gather failure traces for a skill → generate candidate rewrites → judge against rubric → pick Pareto-best → return diff for human approval. " +
          "Call when `evolution_status` shows a skill with high use but high failure rate. " +
          "Returns the procedure; the agent executes the actual rewrite as Edit (which passes through the backup/validate hooks).",
        args: {
          name: tool.schema.string().describe(
            "Skill name to optimize. If empty, the agent should call `evolution_status` first to pick the top candidate."
          ),
        },
        async execute(args) {
          const target = (args.name ?? "").trim()
          if (!target) {
            return {
              output: JSON.stringify({
                error: "missing_skill_name",
                hint: "Call `evolution_status` first to pick the top candidate, then re-invoke with its name.",
              }),
            }
          }
          // Defense against path traversal: `target` comes from LLM tool args,
          // so `../../etc/SKILL.md` would otherwise let an attacker read any
          // file named SKILL.md on the system via this tool's readFileSync.
          if (!/^[a-z0-9][a-z0-9-]*$/i.test(target)) {
            return {
              output: JSON.stringify({
                error: "invalid_skill_name",
                hint: `Skill name must match /^[a-z0-9][a-z0-9-]*$/i — got "${target.slice(0, 64)}"`,
              }),
            }
          }
          const skillPath = path.join(SKILLS_DIR, target, "SKILL.md")
          const resolved = path.resolve(skillPath)
          if (!resolved.startsWith(SKILLS_DIR + path.sep)) {
            return { output: JSON.stringify({ error: "path traversal blocked" }) }
          }
          if (!fs.existsSync(skillPath)) {
            return { output: JSON.stringify({ error: `Skill not found: ${skillPath}` }) }
          }
          const outcomes = loadOutcomes()
          const outcome = outcomes.skills[target]
          const usage = (loadUsage()[target] as UsageRecord) ?? null
          return {
            output: JSON.stringify({
              target,
              skill_path: skillPath,
              current_skill: fs.readFileSync(skillPath, "utf-8"),
              outcome_stats: outcome
                ? { ok: outcome.ok, fail: outcome.fail, last_outcome_at: outcome.last_outcome_at, fail_signals: outcome.fail_signals }
                : { ok: 0, fail: 0, last_outcome_at: null, fail_signals: [] },
              usage_stats: usage
                ? { use: usage.use_count, view: usage.view_count, patch: usage.patch_count, state: usage.state }
                : null,
              procedure: GEPA_PROCEDURE.join("\n"),
              post_apply_reminder: "After the user approves and you apply the Edit, call `mark_skill_optimized` with this skill's name.",
            }, null, 2),
          }
        },
      }),

      evolution_status: tool({
        description:
          "Show outcome stats (success/failure counts) and optimization-candidate ranking for learned skills. " +
          "Use this before optimize_skill to pick the right target, or to monitor skill health.",
        args: {},
        async execute() {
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
              name,
              use: u.use_count,
              ok: o.ok,
              fail: o.fail,
              fail_pct: total > 0 ? Math.round(failRate * 100) : null,
              priority: Math.round(priority * 100) / 100,
              optimized_at: optimized,
            })
          }
          rows.sort((a, b) => b.priority - a.priority)
          return {
            output: JSON.stringify({
              total_skills: learned.size,
              ranking: rows,
              top_candidate: rows[0]?.priority > 0 && (rows[0]?.fail ?? 0) > 0
                ? { name: rows[0].name, reason: `use=${rows[0].use}, fail=${rows[0].fail}/${rows[0].ok + rows[0].fail}` }
                : null,
              hint: rows.length === 0 || rows.every(r => r.use === 0)
                ? "No skills have been used yet. Outcomes accumulate as learned skills get used and sessions go idle."
                : "If top_candidate is set, consider calling `optimize_skill` with its name.",
            }, null, 2),
          }
        },
      }),

      mark_skill_optimized: tool({
        description:
          "INTERNAL — call this after applying an optimized rewrite to a skill, so the plugin records the optimization timestamp. " +
          "Do not call directly; the optimize_skill procedure instructs when to use it.",
        args: {
          name: tool.schema.string().describe("Skill name that was just optimized."),
        },
        async execute(args) {
          const name = (args.name ?? "").trim()
          if (!name) return { output: JSON.stringify({ error: "missing name" }) }
          markOptimized(name)
          return { output: JSON.stringify({ ok: true, skill: name, optimized_at: nowIso() }) }
        },
      }),
    },
  }
}

export function resolveSessionId(inp: any): string {
  // opencode 1.17+ sometimes passes undefined/truncated sessionID in tool
  // hook payloads; resolve from multiple sources. Returns "_unknown_session"
  // (a stable string key) when nothing is available — never undefined, so
  // downstream map access can't produce a bogus "undefined" key.
  const direct = inp?.sessionID
  if (typeof direct === "string" && direct.length >= 8) return direct
  const metaSid = inp?.metadata?.sessionID
  if (typeof metaSid === "string" && metaSid.length >= 8) return metaSid
  const metaSession = inp?.metadata?.session
  if (typeof metaSession === "string" && metaSession.length >= 8) return metaSession
  const envSid =
    process.env.OPOCODE_SESSION_ID ||
    process.env.OPENCODE_SESSION_ID ||
    process.env.SESSION_ID
  if (typeof envSid === "string" && envSid.length >= 8) return envSid
  return "_unknown_session"
}

export function resolveEventSessionId(event: any): string | null {
  const candidates = [
    event?.properties?.sessionID,
    event?.properties?.sessionId,
    event?.properties?.session?.id,
    event?.properties?.session,
    event?.payload?.sessionID,
    event?.payload?.sessionId,
    event?.sessionID,
    event?.sessionId,
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c.length >= 8) return c
  }
  return null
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

export default SelfImprovingSkills
