/**
 * Pure helpers for self-improving-skills. Node built-ins only; every path is an
 * argument (nothing here reads HOME or env), so tests can run in a temp dir.
 * The plugin entry (index.ts) wires these to the real state paths.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import * as crypto from "node:crypto"
import {
  duplicateOf,
  frontmatterDescription,
  learnedCount,
  type SkillFacts,
} from "./similarity.ts"

// ────────────────────────────────────────────────────────────────────────────
// Constants (values from the Claude Code original, see README)
// ────────────────────────────────────────────────────────────────────────────

export const PROVENANCE_KEY = "self-improving-skills"
export const DESC_CAP_NEW = 300
export const BODY_CAP_NEW = 20_000
export const FILE_BYTES_CAP = 64 * 1024
export const STALE_DAYS = 30
export const ARCHIVE_DAYS = 45
export const HEAVY_USE_COUNT = 3
export const BUNDLED_SKILLS: ReadonlySet<string> = new Set(["skill-distiller", "optimize-skill"])

/** Thrown on purpose to stop a tool call. Hooks rethrow it; anything else is swallowed. */
export class SisBlockError extends Error {
  readonly code: string
  constructor(message: string, code = "blocked") {
    super(message.startsWith("[self-improving-skills]") ? message : `[self-improving-skills] ${message}`)
    this.name = "SisBlockError"
    this.code = code
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Paths
// ────────────────────────────────────────────────────────────────────────────

export function isSkillPath(p: string | undefined | null): boolean {
  if (!p) return false
  const norm = String(p).replace(/\\/g, "/")
  return norm.includes("/.config/opencode/skills/") && norm.endsWith("SKILL.md")
}

export function skillNameFromPath(p: string | undefined | null): string | null {
  if (!isSkillPath(p)) return null
  const norm = String(p).replace(/\\/g, "/")
  const idx = norm.lastIndexOf("/")
  if (idx <= 0) return null
  const dir = norm.slice(norm.lastIndexOf("/", idx - 1) + 1, idx)
  return dir || null
}

export type PatchTarget = { path: string; op: "add" | "update" | "delete" | "move_to"; content?: string }

/**
 * Targets named by an apply_patch `patchText`. Relative paths are resolved
 * against `baseDir`. For `add` the added lines (leading "+" stripped) are
 * returned as `content`.
 */
export function parsePatchTargets(patchText: string, baseDir: string): PatchTarget[] {
  const out: PatchTarget[] = []
  if (typeof patchText !== "string") return out
  const resolve = (p: string) => path.resolve(baseDir, p.trim())
  let current: PatchTarget | null = null
  let adding: string[] | null = null
  const flush = () => {
    if (current && adding) current.content = adding.join("\n")
    adding = null
  }
  for (const line of patchText.split(/\r?\n/)) {
    const m = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line)
    if (m) {
      flush()
      const op =
        m[1] === "Add File" ? "add" : m[1] === "Update File" ? "update" : m[1] === "Delete File" ? "delete" : "move_to"
      current = { path: resolve(m[2]), op }
      out.push(current)
      if (op === "add") adding = []
      continue
    }
    if (line.startsWith("*** ")) { flush(); current = null; continue }
    if (adding && line.startsWith("+")) adding.push(line.slice(1))
  }
  flush()
  return out
}

// ────────────────────────────────────────────────────────────────────────────
// SKILL.md validation (new-skill caps + description ratchet)
// ────────────────────────────────────────────────────────────────────────────

export function splitFrontmatter(raw: string): { fm: string; body: string } | null {
  const content = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  if (!content.startsWith("---")) return null
  const end = content.indexOf("\n---", 3)
  if (end < 0) return null
  const after = content.indexOf("\n", end + 1)
  return { fm: content.slice(3, end), body: after < 0 ? "" : content.slice(after + 1) }
}

export function charLen(s: string): number {
  return [...s].length
}

export function validateSkillText(
  raw: string,
  opts: { isNew: boolean; previousText?: string | null },
): { ok: boolean; error?: string } {
  const content = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  if (!content.startsWith("---")) return { ok: false, error: "Missing YAML frontmatter opening `---`" }
  const parts = splitFrontmatter(content)
  if (!parts) return { ok: false, error: "Missing YAML frontmatter closing `---`" }
  const { fm, body } = parts
  if (!/^\s*name\s*:\s*\S+/m.test(fm)) return { ok: false, error: "Frontmatter missing `name:`" }
  const desc = frontmatterDescription(content)
  if (!desc.trim()) return { ok: false, error: "Frontmatter missing `description:`" }
  const nameMatch = fm.match(/^\s*name\s*:\s*"?([^\s"]+)"?/m)
  if (nameMatch) {
    const n = nameMatch[1]
    if (n.length > 64) return { ok: false, error: `name too long (${n.length} > 64)` }
    if (/--/.test(n) && /(^-|-$|--)/.test(n)) return { ok: false, error: `name has invalid hyphens: ${n}` }
  }
  const bytes = Buffer.byteLength(content, "utf-8")
  if (bytes > FILE_BYTES_CAP) {
    return { ok: false, error: `SKILL.md too large (${(bytes / 1024).toFixed(1)}KB > ${FILE_BYTES_CAP / 1024}KB)` }
  }
  const descLen = charLen(desc)
  if (opts.isNew) {
    if (descLen > DESC_CAP_NEW) {
      return {
        ok: false,
        error: `새 스킬의 description이 ${descLen}자입니다. ${DESC_CAP_NEW}자 이하의 한 문장으로 쓰세요`,
      }
    }
    const bodyLen = charLen(body)
    if (bodyLen > BODY_CAP_NEW) {
      return {
        ok: false,
        error: `새 스킬의 본문(frontmatter 제외)이 ${bodyLen}자입니다. ${BODY_CAP_NEW}자 이하로 줄이고 나머지는 references/ 로 옮기세요`,
      }
    }
  } else if (opts.previousText != null) {
    const prevLen = charLen(frontmatterDescription(opts.previousText))
    if (descLen > DESC_CAP_NEW && descLen > prevLen) {
      return {
        ok: false,
        error: `description이 ${prevLen}자에서 ${descLen}자로 늘었습니다. 이미 ${DESC_CAP_NEW}자를 넘는 설명은 더 길어질 수 없습니다 — 줄이거나 그대로 두세요`,
      }
    }
  }
  return { ok: true }
}

export function hasProvenanceMarker(text: string): boolean {
  const head = text.slice(0, 2048)
  return /origin\s*:\s*distilled/.test(head) || head.includes(`provenance: ${PROVENANCE_KEY}`)
}

// ────────────────────────────────────────────────────────────────────────────
// Gate: similar-skill block + library cap (new, marked skills only)
// ────────────────────────────────────────────────────────────────────────────

export type GateResult =
  | { kind: "duplicate"; of: string; score: number; reason: "name" | "description" }
  | { kind: "cap"; count: number; max: number }

export function gateNewSkill(
  name: string,
  text: string,
  inventory: SkillFacts[],
  maxLearned: number,
): GateResult | null {
  return checkSkillChange(name, text, null, () => inventory, maxLearned)
}

export function inventoryChanged(previous: string | null, text: string): boolean {
  return previous === null || hasProvenanceMarker(previous) !== hasProvenanceMarker(text) ||
    frontmatterDescription(previous) !== frontmatterDescription(text)
}

// Promotions consume a slot. Existing learned skills only need a duplicate
// check when their description changes, even if the edit drops the marker.
export function checkSkillChange(name: string, text: string, previous: string | null,
  inventory: () => SkillFacts[], maxLearned: number): GateResult | null {
  if (previous !== null && hasProvenanceMarker(previous)) {
    if (frontmatterDescription(previous) === frontmatterDescription(text)) return null
    return checkLibrary(name, text, inventory(), 0)
  }
  if (!hasProvenanceMarker(text)) return null
  return checkLibrary(name, text, inventory(), maxLearned)
}

function checkLibrary(name: string, text: string, inventory: SkillFacts[], maxLearned: number): GateResult | null {
  // Bundled skills are overwritten on upgrade: not a duplicate target, not part of the cap.
  const others = inventory.filter((f) => f.name !== name && !BUNDLED_SKILLS.has(f.name))
  if (maxLearned > 0) {
    const count = learnedCount(others)
    if (count >= maxLearned) return { kind: "cap", count, max: maxLearned }
  }
  const dup = duplicateOf(name, frontmatterDescription(text), others)
  if (dup) return { kind: "duplicate", of: dup.name, score: dup.score, reason: dup.reason }
  return null
}

export function sha8(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 8)
}

/** Where `content` should be kept in the candidates folder (nothing is written). */
export function candidateTarget(candidatesDir: string, name: string, content: string): { file: string; same: boolean } {
  const dir = path.join(candidatesDir, path.basename(name))
  const first = path.join(dir, "SKILL.md")
  const read = (f: string) => { try { return fs.readFileSync(f, "utf-8") } catch { return null } }
  const cur = read(first)
  if (cur === null) return { file: first, same: false }
  if (cur === content) return { file: first, same: true }
  const second = path.join(dir, `SKILL-${sha8(content)}.md`)
  const cur2 = read(second)
  return { file: second, same: cur2 === content }
}

/** Keep `content` in candidates/<name>/ and return the path. Never overwrites different content. */
export function saveCandidate(candidatesDir: string, name: string, content: string): string {
  const t = candidateTarget(candidatesDir, name, content)
  if (!t.same) {
    fs.mkdirSync(path.dirname(t.file), { recursive: true })
    fs.writeFileSync(t.file, content, "utf-8")
  }
  return t.file
}

// ────────────────────────────────────────────────────────────────────────────
// Rollback — never deletes content
// ────────────────────────────────────────────────────────────────────────────

export type RollbackOutcome = "moved-to-candidates" | "restored" | "restored-stale" | "left-in-place"

/**
 * `existed === false`: the file was created by this call. An invalid new file
 * is moved to candidates (content kept) — an old backup of the same name is
 * never put back into the active tree. Otherwise the backup is restored.
 */
export function rollbackSkill(
  filePath: string,
  backupPath: string | null,
  existed: boolean | undefined,
  candidatesDir: string,
  backupDir: string,
): RollbackOutcome {
  try {
    if (existed === false) {
      const content = fs.readFileSync(filePath, "utf-8")
      const name = skillNameFromPath(filePath) ?? "unknown"
      const t = candidateTarget(candidatesDir, name, content)
      if (t.same) {
        fs.unlinkSync(filePath) // identical content is already kept in candidates
      } else {
        fs.mkdirSync(path.dirname(t.file), { recursive: true })
        try {
          fs.renameSync(filePath, t.file)
        } catch {
          fs.copyFileSync(filePath, t.file)
          fs.unlinkSync(filePath)
        }
      }
      return "moved-to-candidates"
    }
    if (backupPath && fs.existsSync(backupPath)) {
      fs.copyFileSync(backupPath, filePath)
      return "restored"
    }
    const name = skillNameFromPath(filePath)
    if (name) {
      try {
        const prefix = `${name}.`
        const all = fs.readdirSync(backupDir).filter((f) => f.startsWith(prefix) && /^\d[\dTZ-]*\.SKILL\.md$/.test(f.slice(prefix.length))).sort()
        const newest = all[all.length - 1]
        if (newest) {
          fs.copyFileSync(path.join(backupDir, newest), filePath)
          return "restored-stale"
        }
      } catch { /* fall through */ }
    }
    return "left-in-place"
  } catch {
    return "left-in-place"
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Usage records, activity and curation candidates
// ────────────────────────────────────────────────────────────────────────────

export type UsageRecord = {
  use_count: number
  view_count: number
  patch_count: number
  last_used_at: string | null
  last_viewed_at: string | null
  last_patched_at: string | null
  last_user_patched_at?: string | null
  created_at: string
  state: "active" | "stale" | "archived"
  pinned: boolean
  created_by: "agent" | "user" | "team"
  absorbed_into: string | null
}

export function applyBump(
  rec: UsageRecord,
  kind: "use" | "view" | "patch",
  now: string,
  opts: { distilled?: boolean } = {},
): void {
  if (kind === "use") { rec.use_count++; rec.last_used_at = now }
  if (kind === "view") { rec.view_count++; rec.last_viewed_at = now }
  if (kind === "patch") {
    rec.patch_count++
    rec.last_patched_at = now
    // A patch by the distiller itself is maintenance, not a sign the skill is in use.
    if (!opts.distilled) rec.last_user_patched_at = now
  }
}

/** Most recent of use / view / user-patch; falls back to created_at. */
export function lastActivityMs(rec: Partial<UsageRecord>): number | null {
  const times = [rec.last_used_at, rec.last_viewed_at, rec.last_user_patched_at]
    .map((t) => (t ? Date.parse(t) : NaN))
    .filter((t) => Number.isFinite(t))
  if (times.length > 0) return Math.max(...times)
  const c = rec.created_at ? Date.parse(rec.created_at) : NaN
  return Number.isFinite(c) ? c : null
}

export function idleDays(rec: Partial<UsageRecord>, nowMs: number): number | null {
  const last = lastActivityMs(rec)
  return last === null ? null : Math.floor((nowMs - last) / 86_400_000)
}

export type CuratorCandidate = { name: string; idle_days: number; action: "stale" | "archive"; stale_after: number; archive_after: number }

export function curatorCandidates(
  skills: { name: string; rec: Partial<UsageRecord> }[],
  nowMs: number,
): CuratorCandidate[] {
  const out: CuratorCandidate[] = []
  for (const { name, rec } of skills) {
    if (BUNDLED_SKILLS.has(name)) continue
    if (rec.pinned) continue
    if ((rec.created_by ?? "user") !== "agent") continue
    if (rec.state === "archived") continue
    const idle = idleDays(rec, nowMs)
    if (idle === null) continue
    const mult = (rec.use_count ?? 0) >= HEAVY_USE_COUNT ? 2 : 1
    const staleAfter = STALE_DAYS * mult
    const archiveAfter = ARCHIVE_DAYS * mult
    if (idle >= archiveAfter) out.push({ name, idle_days: idle, action: "archive", stale_after: staleAfter, archive_after: archiveAfter })
    else if (idle >= staleAfter) out.push({ name, idle_days: idle, action: "stale", stale_after: staleAfter, archive_after: archiveAfter })
  }
  return out
}

/** Skill names found in archive folders (`<name>` or `<name>.YYYYmmddTHHMMSSZ`). */
export function archivedNames(dirs: string[]): Set<string> {
  const names = new Set<string>()
  for (const dir of dirs) {
    try {
      for (const entry of fs.readdirSync(dir)) {
        names.add(entry.replace(/\.\d{8}T\d{6}Z$/, ""))
      }
    } catch { /* folder missing */ }
  }
  return names
}

/**
 * Bring usage records in line with what is on disk. Returns true if changed.
 * - present on disk but recorded archived → active again
 * - missing from skills but found in an archive folder → archived, no "(deleted)"
 * - missing and nowhere else → archived + "(deleted)" (audit trail kept)
 */
export function reconcileUsage(data: Record<string, any>, existing: Set<string>, inArchive: Set<string>): boolean {
  let changed = false
  for (const key of Object.keys(data)) {
    if (key === "_meta") continue
    const rec = data[key] as UsageRecord | undefined
    if (!rec || typeof rec !== "object") continue
    if (existing.has(key)) {
      if (rec.state === "archived") {
        rec.state = "active"
        rec.absorbed_into = null
        changed = true
      }
      continue
    }
    if (rec.pinned) continue
    if (inArchive.has(key)) {
      if (rec.state !== "archived" || rec.absorbed_into === "(deleted)") {
        rec.state = "archived"
        if (rec.absorbed_into === "(deleted)") rec.absorbed_into = null
        changed = true
      }
    } else if (rec.state !== "archived") {
      rec.state = "archived"
      rec.absorbed_into = "(deleted)"
      changed = true
    }
  }
  return changed
}

// ────────────────────────────────────────────────────────────────────────────
// Nudge: segment counters and thresholds
// ────────────────────────────────────────────────────────────────────────────

export type SessionState = {
  tool_calls: number
  file_edits: number
  nudged_at: string | null
  last_nudge_tool_calls: number
  last_file_edit_ts: string | null
  devlog_nudged_at: string | null
  outcome_recorded: boolean
  skills_used: string[]
  last_updated: string
  seg_start?: { tool_calls: number; file_edits: number } | null
  last_activity_quiet?: boolean | null
  /** Skills scored at the last idle; a correction opening the next turn still counts against them. */
  pending_review?: string[] | null
  /** Id of the last message seen when outcomes were last scored. */
  scored_upto?: string | null
  /** Skills whose failure this session rests only on shell commands: command key -> recorded signal. */
  open_shell_failures?: Record<string, Record<string, string>> | null
}

export type NudgeConfig = { threshold: number; minEdits: number; readonlyThreshold: number }
export type NudgeKind = "edit" | "readonly"

/** Counters since the last nudge / distillation. Old state files have no seg_start. */
export function segmentCounts(s: Pick<SessionState, "tool_calls" | "file_edits"> & Partial<SessionState>): {
  calls: number
  edits: number
} {
  const start = s.seg_start ?? { tool_calls: s.last_nudge_tool_calls ?? 0, file_edits: 0 }
  return {
    calls: Math.max(0, s.tool_calls - (start.tool_calls ?? 0)),
    edits: Math.max(0, s.file_edits - (start.file_edits ?? 0)),
  }
}

export function nudgeKind(s: Pick<SessionState, "tool_calls" | "file_edits"> & Partial<SessionState>, cfg: NudgeConfig): NudgeKind | null {
  const { calls, edits } = segmentCounts(s)
  if (cfg.threshold > 0 && calls >= cfg.threshold && edits >= cfg.minEdits) return "edit"
  if (cfg.readonlyThreshold > 0 && edits === 0 && calls >= cfg.readonlyThreshold) return "readonly"
  return null
}

export function resetSegment(s: Pick<SessionState, "tool_calls" | "file_edits">): { tool_calls: number; file_edits: number } {
  return { tool_calls: s.tool_calls, file_edits: s.file_edits }
}

export type NudgeTarget = { sid: string; s: SessionState; kind: NudgeKind }

export function pickNudgeTarget(
  sessions: Record<string, SessionState>,
  currentSid: string | null,
  cfg: NudgeConfig,
  nowMs: number,
): NudgeTarget | null {
  if (currentSid && currentSid !== "_unknown_session") {
    const my = sessions[currentSid]
    const kind = my ? nudgeKind(my, cfg) : null
    return my && kind ? { sid: currentSid, s: my, kind } : null
  }
  const cutoff = nowMs - 30 * 60 * 1000
  const recent: NudgeTarget[] = []
  for (const [sid, s] of Object.entries(sessions)) {
    if (Date.parse(s.last_updated) < cutoff) continue
    const kind = nudgeKind(s, cfg)
    if (kind) recent.push({ sid, s, kind })
  }
  recent.sort((a, b) => Date.parse(b.s.last_updated) - Date.parse(a.s.last_updated))
  return recent[0] ?? null
}

export function buildNudgeText(t: NudgeTarget): string {
  const { calls, edits } = segmentCounts(t.s)
  const head = "[SYSTEM REMINDER - SELF-IMPROVEMENT NUDGE]\n"
  const tail =
    "\n- 쓰지 않는 것이 기본입니다. 일회성 작업이면 사용자에게 한 줄로 근거를 남기고 넘어갑니다.\n" +
    "- 조용히 무시하는 것은 금지 (AGENTS.md 셀프개선 규칙)"
  if (t.kind === "readonly") {
    return (
      head +
      `세션 ${t.sid.slice(0, 12)}…에서 마지막 증류·권유 이후 파일 편집 없이 도구 호출 ${calls}회가 쌓였습니다. ` +
      "조사·디버깅 끝에 얻은 기법(원인을 좁힌 방법, 확인 절차)이 있는지 이 턴에서 응답하세요:\n" +
      "- 다음에도 쓸 조사·디버깅 기법이 있다면 → `distill_skill` 툴 호출 또는 `skill-distiller` 스킬 로드" +
      tail
    )
  }
  return (
    head +
    `세션 ${t.sid.slice(0, 12)}…에서 마지막 증류·권유 이후 도구 호출 ${calls}회·파일 편집 ${edits}회 ` +
    "누적됐고 아직 스킬로 증류되지 않았습니다. 지금 이 턴에서 반드시 응답하세요:\n" +
    "- 재사용 가능한 기법이 있다면 → `distill_skill` 툴 호출 또는 `skill-distiller` 스킬 로드" +
    tail
  )
}

// ────────────────────────────────────────────────────────────────────────────
// Shell exit codes: when is non-zero just a "no"?
// ────────────────────────────────────────────────────────────────────────────

/** Commands whose exit 1 means "no match / differs / false". */
const PROBE_COMMANDS: ReadonlySet<string> = new Set([
  "grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "diff", "cmp", "test", "[", "[[", "which", "type", "pgrep",
])
/** Commands that do not exit 1 without a shell error message (see SHELL_ERROR). */
const QUIET_COMMANDS: ReadonlySet<string> = new Set(["cd", "echo", "printf", "export", "true", "pwd"])

/** An error from the shell itself (`cd` or a redirection failed), so no probe ran. */
const SHELL_ERROR = /^(?:\S*\/)?(?:(?:ba|z|da|k)?sh|cd):/m

type ShellList = { words: string[]; op: string }[]

/**
 * Splits a command line into simple commands, each with the operator that
 * follows it. Returns null for constructs whose exit status is not readable
 * from the text (substitution, heredoc, grouping, background jobs).
 */
function splitShell(command: string): ShellList | null {
  const out: ShellList = []
  let words: string[] = []
  let word: string | null = null
  let inTest = false
  const endWord = (): void => {
    if (word === null) return
    if (word === "[[") inTest = true
    else if (word === "]]") inTest = false
    words.push(word)
    word = null
  }
  const endCommand = (op: string): void => {
    endWord()
    out.push({ words, op })
    words = []
  }
  const add = (s: string): void => { word = (word ?? "") + s }

  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    const next = command[i + 1] ?? ""
    if (c === "\\") {
      if (next !== "\n") add(next)
      i++
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1)
      if (end < 0) return null
      add(command.slice(i + 1, end))
      i = end
    } else if (c === '"') {
      let j = i + 1
      add("")
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "\\") add(command[++j] ?? "")
        else if (command[j] === "`" || (command[j] === "$" && command[j + 1] === "(")) return null
        else add(command[j])
      }
      if (j >= command.length) return null
      i = j
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord()
    } else if (c === "#" && word === null) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++
    } else if (c === "`" || (c === "$" && next === "(") || (c === "<" && next === "<")) {
      return null
    } else if (inTest && (c === "(" || c === ")" || c === "&" || c === "|")) {
      add(c)
    } else if (c === "(" || c === ")") {
      return null
    } else if (c === ";" || c === "\n") {
      endCommand(";")
    } else if (c === "&") {
      if (next === "&") { endCommand("&&"); i++ }
      else if (next === ">" || /[<>]$/.test(word ?? "")) add(c) // 2>&1, &>file
      else return null
    } else if (c === "|") {
      if (/>$/.test(word ?? "")) add(c) // >|file
      else if (next === "|") { endCommand("||"); i++ }
      else { endCommand("|"); if (next === "&") i++ }
    } else {
      add(c)
    }
  }
  endCommand(";")
  return out
}

/** Drops `VAR=x`, `!`, `do` and wrappers such as sudo or `timeout N`. */
function stripPrefixes(words: string[]): string[] {
  let i = 0
  for (;;) {
    const w = words[i]
    if (w === undefined) break
    if (/^[A-Za-z_]\w*\+?=/.test(w) || ["!", "do", "sudo", "time", "env"].includes(w)) i++
    else if (w === "command" && !/^-[vV]$/.test(words[i + 1] ?? "")) i++
    else if (w === "nice") i += words[i + 1] === "-n" ? 3 : 1
    else if (w === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(words[i + 1] ?? "")) i += 2
    else break
  }
  return words.slice(i)
}

function isProbe(words: string[]): boolean {
  const name = (words[0] ?? "").split("/").pop() ?? ""
  if (PROBE_COMMANDS.has(name)) return true
  if (name === "command") return /^-[vV]$/.test(words[1] ?? "")
  if (name !== "git") return false
  let i = 1
  while (words[i] === "-C" || words[i] === "-c" || words[i] === "--no-pager") i += words[i] === "--no-pager" ? 1 : 2
  const sub = words[i]
  const rest = words.slice(i + 1)
  if (sub === "grep" || sub === "diff" || sub === "check-ignore" || sub === "show-ref") return true
  if (sub === "merge-base") return rest.includes("--is-ancestor")
  return sub === "config" && rest.some((a) => a.startsWith("--get"))
}

/**
 * True only when `exit` is 1 and the command line shows that it can only have
 * come from a search or test command. Anything uncertain is false. `output`
 * is what the call printed, to rule out errors of the shell itself.
 */
export function isBenignExit(command: string, exit: number, output = ""): boolean {
  if (exit !== 1 || SHELL_ERROR.test(output)) return false
  const list = splitShell(command)
  if (!list) return false

  for (const { words } of list) {
    const w = stripPrefixes(words)
    if (["if", "while", "until", "case"].includes(w[0])) return false
    if (w[0] === "set" && w.some((a) => a === "pipefail" || a === "errexit" || /^-[A-Za-z]*e/.test(a))) return false
  }

  // Group into `;` / newline segments; the last one decides the status.
  const segments: ShellList[] = []
  let segment: ShellList = []
  for (const cmd of list) {
    segment.push(cmd)
    if (cmd.op !== ";") continue
    if (segment.some((c) => c.words.length > 0)) segments.push(segment)
    segment = []
  }
  // A `for` loop ends with the status of the last command in its body.
  while (segments.length > 1) {
    const tail = segments[segments.length - 1]
    if (tail.length !== 1 || tail[0].words[0] !== "done") break
    segments.pop()
  }
  let last = segments[segments.length - 1]
  if (!last) return false

  const or = last.map((c) => c.op).lastIndexOf("||")
  if (or >= 0) last = last.slice(or + 1)

  // Each `&&` operand is a candidate; a pipeline reports its last command.
  let probed = false
  for (const cmd of last) {
    if (cmd.op === "|") continue
    const w = stripPrefixes(cmd.words)
    if (isProbe(w)) probed = true
    else if (!QUIET_COMMANDS.has(w[0])) return false
  }
  return probed
}
