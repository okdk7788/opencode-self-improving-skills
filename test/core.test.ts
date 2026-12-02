import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  applyBump,
  archivedNames,
  buildNudgeText,
  curatorCandidates,
  gateNewSkill,
  idleDays,
  lastActivityMs,
  nudgeKind,
  parsePatchTargets,
  pickNudgeTarget,
  reconcileUsage,
  resetSegment,
  rollbackSkill,
  saveCandidate,
  sha8,
  validateSkillText,
  type NudgeConfig,
  type SessionState,
  type UsageRecord,
} from "../core.ts"
import { factsFromText, type SkillFacts } from "../similarity.ts"

const MARK = "metadata:\n  provenance: self-improving-skills\n  origin: distilled\n"
const skill = (name: string, desc: string, body = "# T\nbody\n", marked = true) =>
  `---\nname: ${name}\ndescription: ${desc}\n${marked ? MARK : ""}---\n${body}`

function tmpRoot(): { root: string; skills: string; cand: string; backups: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sis-core-"))
  const skills = path.join(root, ".config", "opencode", "skills")
  const cand = path.join(root, "candidates")
  const backups = path.join(root, "backups")
  for (const d of [skills, cand, backups]) fs.mkdirSync(d, { recursive: true })
  return { root, skills, cand, backups }
}

// ── caps ────────────────────────────────────────────────────────────────────

test("new skill: description 300 chars ok, 301 rejected", () => {
  assert.equal(validateSkillText(skill("a-b", "x".repeat(300)), { isNew: true }).ok, true)
  const r = validateSkillText(skill("a-b", "x".repeat(301)), { isNew: true })
  assert.equal(r.ok, false)
  assert.match(r.error!, /301/)
})

test("new skill: folded (>- and |) description is counted in full", () => {
  const folded = `---\nname: a-b\ndescription: >-\n  ${"word ".repeat(40)}\n  ${"more ".repeat(40)}\n---\n# T\nbody\n`
  assert.equal(validateSkillText(folded, { isNew: true }).ok, false)
  const literal = `---\nname: a-b\ndescription: |\n  ${"word ".repeat(40)}\n  ${"more ".repeat(40)}\n---\n# T\nbody\n`
  assert.equal(validateSkillText(literal, { isNew: true }).ok, false)
  const short = `---\nname: a-b\ndescription: >-\n  short one\n  line\n---\n# T\nbody\n`
  assert.equal(validateSkillText(short, { isNew: true }).ok, true)
})

test("new skill: body 20,000 chars ok, 20,001 rejected (frontmatter excluded)", () => {
  const ok = skill("a-b", "d", "x".repeat(20_000))
  assert.equal(validateSkillText(ok, { isNew: true }).ok, true)
  const bad = validateSkillText(skill("a-b", "d", "x".repeat(20_001)), { isNew: true })
  assert.equal(bad.ok, false)
  assert.match(bad.error!, /20001/)
})

test("Korean text is counted in characters, so a 20,000-char Hangul body passes the 64KB file cap", () => {
  const hangul = skill("a-b", "설명", "가".repeat(20_000))
  assert.equal(validateSkillText(hangul, { isNew: true }).ok, true)
  const desc300 = skill("a-b", "가".repeat(300))
  assert.equal(validateSkillText(desc300, { isNew: true }).ok, true)
})

test("file byte cap is 64KB", () => {
  const big = skill("a-b", "d", "x".repeat(66 * 1024))
  assert.equal(validateSkillText(big, { isNew: false }).ok, false)
  const fine = skill("a-b", "d", "x".repeat(40 * 1024))
  assert.equal(validateSkillText(fine, { isNew: false }).ok, true)
})

test("existing skill: body is not capped, long description may shrink or stay but not grow", () => {
  const prev = skill("a-b", "x".repeat(400))
  assert.equal(validateSkillText(skill("a-b", "x".repeat(400), "y".repeat(30_000)), { isNew: false, previousText: prev }).ok, true)
  assert.equal(validateSkillText(skill("a-b", "x".repeat(350)), { isNew: false, previousText: prev }).ok, true)
  const grow = validateSkillText(skill("a-b", "x".repeat(401)), { isNew: false, previousText: prev })
  assert.equal(grow.ok, false)
  assert.match(grow.error!, /400자에서 401자/)
})

test("existing skill with a short description may be edited within the cap", () => {
  const prev = skill("a-b", "x".repeat(100))
  assert.equal(validateSkillText(skill("a-b", "x".repeat(300)), { isNew: false, previousText: prev }).ok, true)
})

test("basic frontmatter errors still reported", () => {
  assert.equal(validateSkillText("no frontmatter", { isNew: true }).ok, false)
  assert.equal(validateSkillText("---\nname: a\n", { isNew: true }).ok, false)
  assert.equal(validateSkillText("---\ndescription: d\n---\nb", { isNew: true }).ok, false)
})

// ── rollback ────────────────────────────────────────────────────────────────

test("rollback of a NEW invalid file moves it to candidates and does not restore an old backup", () => {
  const { skills, cand, backups } = tmpRoot()
  const dir = path.join(skills, "gone-skill")
  fs.mkdirSync(dir)
  const file = path.join(dir, "SKILL.md")
  // an older backup of a same-named skill (deleted earlier) must NOT come back
  const old = path.join(backups, "gone-skill.20260101T000000000Z.SKILL.md")
  fs.writeFileSync(old, skill("gone-skill", "old version"))
  const bad = skill("gone-skill", "x".repeat(400))
  fs.writeFileSync(file, bad)

  const outcome = rollbackSkill(file, old, false, cand, backups)
  assert.equal(outcome, "moved-to-candidates")
  assert.equal(fs.existsSync(file), false, "active tree has no SKILL.md")
  assert.equal(fs.readFileSync(path.join(cand, "gone-skill", "SKILL.md"), "utf-8"), bad, "content is kept, not deleted")
  assert.equal(fs.readFileSync(old, "utf-8"), skill("gone-skill", "old version"), "backup untouched")
})

test("rollback of a new file with different content already in candidates keeps both (SKILL-<sha8>.md)", () => {
  const { skills, cand, backups } = tmpRoot()
  fs.mkdirSync(path.join(skills, "dup"))
  const file = path.join(skills, "dup", "SKILL.md")
  saveCandidate(cand, "dup", "first")
  fs.writeFileSync(file, "second")
  assert.equal(rollbackSkill(file, null, false, cand, backups), "moved-to-candidates")
  assert.equal(fs.readFileSync(path.join(cand, "dup", "SKILL.md"), "utf-8"), "first")
  assert.equal(fs.readFileSync(path.join(cand, "dup", `SKILL-${sha8("second")}.md`), "utf-8"), "second")
})

test("rollback of an EXISTING file restores the backup", () => {
  const { skills, cand, backups } = tmpRoot()
  fs.mkdirSync(path.join(skills, "keep"))
  const file = path.join(skills, "keep", "SKILL.md")
  const bak = path.join(backups, "keep.1.SKILL.md")
  fs.writeFileSync(bak, "good")
  fs.writeFileSync(file, "broken")
  assert.equal(rollbackSkill(file, bak, true, cand, backups), "restored")
  assert.equal(fs.readFileSync(file, "utf-8"), "good")
})

test("rollback with no existed record falls back to newest backup, or leaves the file", () => {
  const { skills, cand, backups } = tmpRoot()
  fs.mkdirSync(path.join(skills, "unk"))
  const file = path.join(skills, "unk", "SKILL.md")
  fs.writeFileSync(file, "broken")
  assert.equal(rollbackSkill(file, null, undefined, cand, backups), "left-in-place")
  assert.equal(fs.readFileSync(file, "utf-8"), "broken")
  fs.writeFileSync(path.join(backups, "unk.20260101.SKILL.md"), "older")
  fs.writeFileSync(path.join(backups, "unk.20260102.SKILL.md"), "newest")
  assert.equal(rollbackSkill(file, null, undefined, cand, backups), "restored-stale")
  assert.equal(fs.readFileSync(file, "utf-8"), "newest")
})

// ── apply_patch headers ─────────────────────────────────────────────────────

test("parsePatchTargets reads Add/Update/Delete/Move headers, absolute and relative", () => {
  const patch = [
    "*** Begin Patch",
    "*** Add File: /abs/.config/opencode/skills/new-one/SKILL.md",
    "+---",
    "+name: new-one",
    "+---",
    "*** Update File: rel/skills/old/SKILL.md",
    "@@",
    "-a",
    "+b",
    "*** Move to: rel/skills/renamed/SKILL.md",
    "*** Delete File: /abs/other.txt",
    "*** End Patch",
  ].join("\n")
  const t = parsePatchTargets(patch, "/work/dir")
  assert.deepEqual(
    t.map((x) => [x.op, x.path]),
    [
      ["add", "/abs/.config/opencode/skills/new-one/SKILL.md"],
      ["update", "/work/dir/rel/skills/old/SKILL.md"],
      ["move_to", "/work/dir/rel/skills/renamed/SKILL.md"],
      ["delete", "/abs/other.txt"],
    ],
  )
  assert.equal(t[0].content, "---\nname: new-one\n---")
  assert.equal(t[1].content, undefined)
})

test("parsePatchTargets tolerates empty or non-string input", () => {
  assert.deepEqual(parsePatchTargets("", "/x"), [])
  assert.deepEqual(parsePatchTargets(undefined as any, "/x"), [])
})

// ── activity and idle ───────────────────────────────────────────────────────

function rec(over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    use_count: 0, view_count: 0, patch_count: 0,
    last_used_at: null, last_viewed_at: null, last_patched_at: null, last_user_patched_at: null,
    created_at: "2026-01-01T00:00:00Z", state: "active", pinned: false, created_by: "agent", absorbed_into: null,
    ...over,
  }
}

test("distiller patch is not activity; user patch records last_user_patched_at", () => {
  const r = rec()
  applyBump(r, "patch", "2026-02-01T00:00:00Z", { distilled: true })
  assert.equal(r.patch_count, 1)
  assert.equal(r.last_patched_at, "2026-02-01T00:00:00Z")
  assert.equal(r.last_user_patched_at, null)
  applyBump(r, "patch", "2026-02-02T00:00:00Z", { distilled: false })
  assert.equal(r.last_user_patched_at, "2026-02-02T00:00:00Z")
})

test("idle uses the MOST RECENT of use / view / user patch (not the first non-null)", () => {
  const r = rec({
    last_used_at: "2026-01-10T00:00:00Z",
    last_viewed_at: "2026-03-01T00:00:00Z",
    last_user_patched_at: "2026-02-01T00:00:00Z",
    last_patched_at: "2026-06-01T00:00:00Z", // distiller patch — ignored
  })
  assert.equal(lastActivityMs(r), Date.parse("2026-03-01T00:00:00Z"))
  assert.equal(idleDays(r, Date.parse("2026-03-11T00:00:00Z")), 10)
  // a later use wins over an earlier view
  const r2 = rec({ last_used_at: "2026-05-01T00:00:00Z", last_viewed_at: "2026-03-01T00:00:00Z" })
  assert.equal(lastActivityMs(r2), Date.parse("2026-05-01T00:00:00Z"))
})

test("idle falls back to created_at when nothing else is recorded", () => {
  assert.equal(idleDays(rec(), Date.parse("2026-01-11T00:00:00Z")), 10)
})

const DAY = 86_400_000
const NOW = Date.parse("2026-06-01T00:00:00Z")
const ago = (d: number) => new Date(NOW - d * DAY).toISOString()
const cand = (r: Partial<UsageRecord>, name = "s") => curatorCandidates([{ name, rec: r }], NOW)

test("stale at 30 days, archive at 45 days", () => {
  assert.equal(cand(rec({ last_used_at: ago(29) })).length, 0)
  assert.equal(cand(rec({ last_used_at: ago(30) }))[0]?.action, "stale")
  assert.equal(cand(rec({ last_used_at: ago(44) }))[0]?.action, "stale")
  assert.equal(cand(rec({ last_used_at: ago(45) }))[0]?.action, "archive")
})

test("used 3+ times doubles the limits (60 / 90)", () => {
  assert.equal(cand(rec({ use_count: 3, last_used_at: ago(59) })).length, 0)
  assert.equal(cand(rec({ use_count: 3, last_used_at: ago(60) }))[0]?.action, "stale")
  assert.equal(cand(rec({ use_count: 3, last_used_at: ago(89) }))[0]?.action, "stale")
  assert.equal(cand(rec({ use_count: 3, last_used_at: ago(90) }))[0]?.action, "archive")
  assert.equal(cand(rec({ use_count: 2, last_used_at: ago(45) }))[0]?.action, "archive")
})

test("user-authored, pinned and bundled skills are never candidates", () => {
  assert.equal(cand(rec({ created_by: "user", last_used_at: ago(200) })).length, 0)
  assert.equal(cand(rec({ pinned: true, last_used_at: ago(200) })).length, 0)
  assert.equal(cand(rec({ last_used_at: ago(200) }), "skill-distiller").length, 0)
  assert.equal(cand(rec({ last_used_at: ago(200) }), "optimize-skill").length, 0)
  assert.equal(cand(rec({ last_used_at: ago(200) }), "other-skill").length, 1)
})

// ── archive reconcile ───────────────────────────────────────────────────────

test("missing skill found in the archive folder is archived WITHOUT (deleted)", () => {
  const data: any = { _meta: {}, foo: rec(), bar: rec() }
  const changed = reconcileUsage(data, new Set(), new Set(["foo"]))
  assert.equal(changed, true)
  assert.equal(data.foo.state, "archived")
  assert.equal(data.foo.absorbed_into, null)
  assert.equal(data.bar.state, "archived")
  assert.equal(data.bar.absorbed_into, "(deleted)")
})

test("a skill that was marked (deleted) but sits in the archive loses the (deleted) mark", () => {
  const data: any = { foo: rec({ state: "archived", absorbed_into: "(deleted)" }) }
  assert.equal(reconcileUsage(data, new Set(), new Set(["foo"])), true)
  assert.equal(data.foo.absorbed_into, null)
})

test("an archived record whose skill is back on disk becomes active again", () => {
  const data: any = { foo: rec({ state: "archived", absorbed_into: "(deleted)" }) }
  assert.equal(reconcileUsage(data, new Set(["foo"]), new Set()), true)
  assert.equal(data.foo.state, "active")
  assert.equal(data.foo.absorbed_into, null)
})

test("pinned missing skills are left alone", () => {
  const data: any = { foo: rec({ pinned: true }) }
  assert.equal(reconcileUsage(data, new Set(), new Set()), false)
  assert.equal(data.foo.state, "active")
})

test("archivedNames strips the timestamp suffix and reads several folders", () => {
  const { root } = tmpRoot()
  const a = path.join(root, "archive")
  const b = path.join(root, "dot-archive")
  fs.mkdirSync(path.join(a, "alpha"), { recursive: true })
  fs.mkdirSync(path.join(a, "beta.20260102T030405Z"), { recursive: true })
  fs.mkdirSync(path.join(b, "gamma"), { recursive: true })
  assert.deepEqual([...archivedNames([a, b, path.join(root, "missing")])].sort(), ["alpha", "beta", "gamma"])
})

// ── nudge thresholds ────────────────────────────────────────────────────────

const CFG: NudgeConfig = { threshold: 40, minEdits: 3, readonlyThreshold: 80 }
const S = (calls: number, edits: number, over: Partial<SessionState> = {}): SessionState => ({
  tool_calls: calls, file_edits: edits, nudged_at: null, last_nudge_tool_calls: 0, last_file_edit_ts: null,
  devlog_nudged_at: null, outcome_recorded: false, skills_used: [], last_updated: new Date().toISOString(), ...over,
})

test("edit threshold: 39 calls no, 40 yes", () => {
  assert.equal(nudgeKind(S(39, 3), CFG), null)
  assert.equal(nudgeKind(S(40, 3), CFG), "edit")
})

test("min edits: 2 edits no, 3 yes", () => {
  assert.equal(nudgeKind(S(40, 2), CFG), null)
  assert.equal(nudgeKind(S(40, 3), CFG), "edit")
})

test("read-only threshold: 79 calls no, 80 yes, only with 0 edits", () => {
  assert.equal(nudgeKind(S(79, 0), CFG), null)
  assert.equal(nudgeKind(S(80, 0), CFG), "readonly")
  assert.equal(nudgeKind(S(80, 1), CFG), null)
  assert.equal(nudgeKind(S(80, 2), CFG), null)
})

test("0 turns a threshold off", () => {
  assert.equal(nudgeKind(S(500, 0), { ...CFG, readonlyThreshold: 0 }), null)
  assert.equal(nudgeKind(S(500, 9), { ...CFG, threshold: 0 }), null)
})

test("segment: counts restart from seg_start", () => {
  const s = S(100, 10, { seg_start: resetSegment(S(90, 9)) })
  assert.equal(nudgeKind(s, CFG), null) // 10 calls, 1 edit since the reset
  const s2 = S(135, 12, { seg_start: { tool_calls: 90, file_edits: 9 } })
  assert.equal(nudgeKind(s2, CFG), "edit") // 45 calls, 3 edits
  const ro = S(190, 9, { seg_start: { tool_calls: 100, file_edits: 9 } })
  assert.equal(nudgeKind(ro, CFG), "readonly") // 90 calls, 0 edits in the segment
})

test("old state files without seg_start derive the segment from last_nudge_tool_calls", () => {
  const old = S(50, 5, { nudged_at: "2026-01-01T00:00:00Z", last_nudge_tool_calls: 30 })
  assert.equal("seg_start" in old, false)
  assert.equal(nudgeKind(old, CFG), null) // only 20 calls since the old nudge
  const old2 = S(75, 5, { nudged_at: "2026-01-01T00:00:00Z", last_nudge_tool_calls: 30 })
  assert.equal(nudgeKind(old2, CFG), "edit") // 45 calls
  // never nudged before: segment starts at 0
  assert.equal(nudgeKind(S(40, 3), CFG), "edit")
})

test("pickNudgeTarget: current session, and the most recent qualifying one within 30 minutes", () => {
  const now = Date.now()
  const recent = new Date(now - 5 * 60_000).toISOString()
  const stale = new Date(now - 60 * 60_000).toISOString()
  const sessions = {
    a: S(45, 4, { last_updated: stale }),
    b: S(45, 4, { last_updated: recent }),
    c: S(10, 0, { last_updated: recent }),
  }
  assert.equal(pickNudgeTarget(sessions, "c", CFG, now), null)
  assert.equal(pickNudgeTarget(sessions, "a", CFG, now)?.sid, "a")
  assert.equal(pickNudgeTarget(sessions, null, CFG, now)?.sid, "b")
  const t = pickNudgeTarget(sessions, null, CFG, now)!
  assert.match(buildNudgeText(t), /쓰지 않는 것이 기본/)
  const ro = pickNudgeTarget({ r: S(85, 0, { last_updated: recent }) }, null, CFG, now)!
  assert.equal(ro.kind, "readonly")
  assert.match(buildNudgeText(ro), /조사·디버깅/)
})

// ── gate ────────────────────────────────────────────────────────────────────

function inv(entries: [string, string, boolean?][]): SkillFacts[] {
  return entries.map(([n, d, p]) => factsFromText(n, skill(n, d, "b", p ?? true), p ?? true))
}

test("gate: similar new marked skill is blocked, reports the existing one", () => {
  const existing = inv([["sqlite-migration-ordering", "Use when ordering sqlite schema migrations by version number"]])
  const text = skill("migration-version-ordering", "Use when ordering sqlite schema migrations by version")
  const g = gateNewSkill("migration-version-ordering", text, existing, 100)
  assert.equal(g?.kind, "duplicate")
  assert.equal((g as any).of, "sqlite-migration-ordering")
})

test("gate: unrelated new skill passes", () => {
  const existing = inv([["sqlite-migration-ordering", "Use when ordering sqlite schema migrations by version number"]])
  const text = skill("react-effect-cleanup", "Use when a useEffect subscription leaks after unmount")
  assert.equal(gateNewSkill("react-effect-cleanup", text, existing, 100), null)
})

test("gate: a skill without the provenance marker is not gated (even if identical to an existing one, even at the cap)", () => {
  const existing = inv([["sqlite-migration-ordering", "Use when ordering sqlite schema migrations by version number"]])
  const text = skill("sqlite-migration-ordering-copy", "Use when ordering sqlite schema migrations by version number", "b", false)
  assert.equal(gateNewSkill("sqlite-migration-ordering-copy", text, existing, 1), null)
})

test("gate: library cap counts only marked skills; 99 ok, 100 blocks", () => {
  const mk = (n: number) =>
    inv(Array.from({ length: n }, (_, i) => [`skill-number-${i}-aaa${"b".repeat(i)}`, `unique${i}word${"x".repeat(i)} topic${i}`] as [string, string]))
  const text = skill("brand-new-thing", "completely different qwerty zxcvb")
  assert.equal(gateNewSkill("brand-new-thing", text, mk(99), 100), null)
  const g = gateNewSkill("brand-new-thing", text, mk(100), 100)
  assert.equal(g?.kind, "cap")
  // unmarked skills in the library do not count
  const unmarked = inv(Array.from({ length: 150 }, (_, i) => [`um-${i}-zzz`, `plain${i} text${i}`, false] as [string, string, boolean]))
  assert.equal(gateNewSkill("brand-new-thing", text, unmarked, 100), null)
})

test("saveCandidate: first copy, same content reused, different content gets a sha8 sibling", () => {
  const { cand } = tmpRoot()
  const p1 = saveCandidate(cand, "x", "one")
  assert.equal(p1, path.join(cand, "x", "SKILL.md"))
  assert.equal(saveCandidate(cand, "x", "one"), p1)
  const p2 = saveCandidate(cand, "x", "two")
  assert.equal(p2, path.join(cand, "x", `SKILL-${sha8("two")}.md`))
  assert.equal(fs.readFileSync(p1, "utf-8"), "one")
  assert.deepEqual(fs.readdirSync(path.join(cand, "x")).sort(), ["SKILL.md", `SKILL-${sha8("two")}.md`].sort())
})
