import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

// State paths are computed when index.ts loads, so point HOME at a temp dir first.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sis-hooks-"))
process.env.HOME = HOME
process.env.SIS_MAX_LEARNED_SKILLS = "100"
delete process.env.SIS_DEBUG
const SKILLS = path.join(HOME, ".config", "opencode", "skills")
const STATE = path.join(HOME, ".config", "opencode", "self-improve")
fs.mkdirSync(SKILLS, { recursive: true })

const { SelfImprovingSkills } = await import("../index.ts")

const client: any = { app: { log: async () => {} }, session: { messages: async () => ({ data: [] }) } }
const hooks: any = await (SelfImprovingSkills as any)({ client, directory: HOME })

const MARK = "metadata:\n  provenance: self-improving-skills\n  origin: distilled\n"
const skill = (name: string, desc: string, body = "# T\nbody\n") =>
  `---\nname: ${name}\ndescription: ${desc}\n${MARK}---\n${body}`
const skillFile = (name: string) => path.join(SKILLS, name, "SKILL.md")
let n = 0
const callID = () => `call-${++n}`
const SID = "session-hooks-test"

async function before(tool: string, args: any, id = callID()) {
  await hooks["tool.execute.before"]({ tool, sessionID: SID, callID: id }, { args })
  return id
}
async function after(tool: string, args: any, id: string) {
  await hooks["tool.execute.after"]({ tool, sessionID: SID, callID: id, args }, { title: "", output: "", metadata: {} })
}

test("write of a new skill with a 301-char description is refused before anything is written", async () => {
  const f = skillFile("too-long-desc")
  await assert.rejects(before("write", { filePath: f, content: skill("too-long-desc", "x".repeat(301)) }), /규칙에 맞지 않아/)
  assert.equal(fs.existsSync(f), false)
})

test("write of a new skill with a 20,001-char body is refused", async () => {
  await assert.rejects(
    before("write", { filePath: skillFile("long-body"), content: skill("long-body", "short", "x".repeat(20_001)) }),
    /20001/,
  )
})

test("a similar new skill is blocked and kept in candidates; the existing one is not touched", async () => {
  fs.mkdirSync(path.join(SKILLS, "sqlite-migration-ordering"))
  fs.writeFileSync(
    skillFile("sqlite-migration-ordering"),
    skill("sqlite-migration-ordering", "Use when ordering sqlite schema migrations by version number"),
  )
  const content = skill("migration-version-ordering", "Use when ordering sqlite schema migrations by version")
  await assert.rejects(
    before("write", { filePath: skillFile("migration-version-ordering"), content }),
    (e: any) => /sqlite-migration-ordering/.test(e.message) && /patch/.test(e.message) && /candidates/.test(e.message),
  )
  assert.equal(fs.existsSync(skillFile("migration-version-ordering")), false)
  assert.equal(fs.readFileSync(path.join(STATE, "candidates", "migration-version-ordering", "SKILL.md"), "utf-8"), content)
})

test("patching an existing skill is not gated, even with near-identical content", async () => {
  const content = skill("sqlite-migration-ordering", "Use when ordering sqlite schema migrations by version number", "# T\nnew gotcha\n")
  const id = await before("write", { filePath: skillFile("sqlite-migration-ordering"), content })
  fs.writeFileSync(skillFile("sqlite-migration-ordering"), content)
  await after("write", { filePath: skillFile("sqlite-migration-ordering") }, id)
  assert.match(fs.readFileSync(skillFile("sqlite-migration-ordering"), "utf-8"), /new gotcha/)
})

test("V1 apply_patch checks descriptions across additions in output.args", async () => {
  const add = (id: string) => `*** Add File: ${skillFile(id)}\n${skill(id, "Map coastal erosion along cliffs").split("\n").map(line => "+" + line).join("\n")}`
  const patchText = `*** Begin Patch\n${add("delta")}\n${add("ocean")}\n*** End Patch`
  await assert.rejects(before("apply_patch", { patchText }), { name: "SisBlockError", code: "duplicate" })
  assert.equal(fs.readFileSync(path.join(STATE, "candidates/ocean/SKILL.md"), "utf8"), skill("ocean", "Map coastal erosion along cliffs"))
})

test("apply_patch Add File of an oversize new skill is refused (path taken from the patch header)", async () => {
  const f = skillFile("patch-added")
  const body = skill("patch-added", "x".repeat(400)).split("\n").map((l) => "+" + l).join("\n")
  const patchText = `*** Begin Patch\n*** Add File: ${f}\n${body}\n*** End Patch`
  await assert.rejects(before("apply_patch", { patchText }), /규칙에 맞지 않아/)
})

test("V1 reports an explicit failure after a valid but partial write", async () => {
  const filePath = skillFile("partial-write")
  const args = { filePath, content: skill("partial-write", "Select laboratory microscope lenses") }
  const id = await before("write", args)
  fs.mkdirSync(path.dirname(filePath))
  fs.writeFileSync(filePath, args.content)
  await assert.rejects(hooks["tool.execute.after"]({ tool: "write", args, callID: id, sessionID: SID, status: "error" }, {}), /moved-to-candidates/)
  assert.equal(fs.existsSync(filePath), false)
})

test("non-skill files never block the tool", async () => {
  await before("write", { filePath: path.join(HOME, "notes.md"), content: "x".repeat(100_000) })
})

test("real internal errors (throwing args) are swallowed in before and after hooks", async () => {
  const boomArgs = { get filePath(): string { throw new Error("boom") } }
  await before("write", boomArgs)
  await before("apply_patch", { patchText: { toString() { throw new Error("boom") } } })
  const id = callID()
  await hooks["tool.execute.after"](
    { tool: "write", sessionID: SID, callID: id, args: boomArgs },
    { title: "", output: "", metadata: {} },
  )
})

test("after hook: an invalid NEW skill is moved to candidates and the old backup is not restored", async () => {
  const f = skillFile("revived")
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const backups = path.join(STATE, "backups")
  fs.mkdirSync(backups, { recursive: true })
  const stale = path.join(backups, "revived.20260101T000000000Z.SKILL.md")
  fs.writeFileSync(stale, skill("revived", "old"))
  // edit-style call: the file does not exist at before time, then appears with bad content
  // edit with oldString "" creates the file: it passes the before-check with valid content,
  // then the file on disk turns out invalid (simulating what the tool actually wrote)
  const id = await before("edit", { filePath: f, oldString: "", newString: skill("revived", "fine") })
  fs.writeFileSync(f, skill("revived", "x".repeat(400)))
  await assert.rejects(after("edit", { filePath: f, oldString: "", newString: "" }, id), /moved-to-candidates/)
  assert.equal(fs.existsSync(f), false)
  assert.ok(fs.existsSync(path.join(STATE, "candidates", "revived", "SKILL.md")))
  assert.ok(fs.existsSync(stale), "backup file kept")
})

test("after hook: a broken edit to an EXISTING skill is rolled back from the backup", async () => {
  const f = skillFile("sqlite-migration-ordering")
  const good = fs.readFileSync(f, "utf-8")
  const id = await before("edit", { filePath: f, oldString: "a", newString: "b" })
  fs.writeFileSync(f, "no frontmatter at all")
  await assert.rejects(after("edit", { filePath: f }, id), /validation failed/)
  assert.equal(fs.readFileSync(f, "utf-8"), good)
})

test("no debug log without SIS_DEBUG", () => {
  assert.equal(fs.existsSync(path.join(STATE, "logs", "plugin-debug.log")), false)
})

test("distill_skill returns neighbours, library and caps", async () => {
  const out = await hooks.tool.distill_skill.execute({ context: "x" }, { sessionID: SID })
  const j = JSON.parse(out.output ?? out)
  assert.deepEqual(j.caps, { new_description_chars: 300, new_body_chars: 20000 })
  assert.equal(j.library.max, 100)
  assert.ok(Array.isArray(j.neighbours))
})

test("curator_status lists archive candidates and the archive hint", async () => {
  const usagePath = path.join(STATE, "skill_usage.json")
  const old = new Date(Date.now() - 50 * 86_400_000).toISOString()
  fs.writeFileSync(usagePath, JSON.stringify({
    _meta: { sessions: {}, nudges: {} },
    "sqlite-migration-ordering": {
      use_count: 0, view_count: 0, patch_count: 1, last_used_at: null, last_viewed_at: old,
      last_patched_at: new Date().toISOString(), created_at: old, state: "active", pinned: false,
      created_by: "agent", absorbed_into: null,
    },
  }))
  const out = await hooks.tool.curator_status.execute({}, { sessionID: SID })
  const j = JSON.parse(out.output ?? out)
  assert.deepEqual(j.archive_candidates.map((c: any) => c.name), ["sqlite-migration-ordering"])
  assert.match(j.hint, /archive/)
})

test("apply_patch touching two existing skills: both broken edits are restored and both names are reported", async () => {
  const names = ["multi-one", "multi-two"]
  const good: Record<string, string> = {}
  for (const n of names) {
    fs.mkdirSync(path.join(SKILLS, n), { recursive: true })
    good[n] = skill(n, `unique ${n} topic zzq${n.length}`)
    fs.writeFileSync(skillFile(n), good[n])
  }
  const patchText = `*** Begin Patch\n${names.map((n) => `*** Update File: ${skillFile(n)}\n@@\n-a\n+b`).join("\n")}\n*** End Patch`
  const id = await before("apply_patch", { patchText })
  for (const n of names) fs.writeFileSync(skillFile(n), "broken, no frontmatter")
  await assert.rejects(after("apply_patch", { patchText }, id), (e: any) => /multi-one/.test(e.message) && /multi-two/.test(e.message))
  for (const n of names) assert.equal(fs.readFileSync(skillFile(n), "utf-8"), good[n])
})

test("a new distilled skill with a name close to a bundled skill is not blocked", async () => {
  for (const n of ["optimize-skill", "skill-distiller"]) {
    fs.mkdirSync(path.join(SKILLS, n), { recursive: true })
    fs.writeFileSync(skillFile(n), skill(n, n === "optimize-skill" ? "Use when optimizing a skill from failure traces" : "Use when distilling techniques"))
  }
  const content = skill("skill-optimize-guide", "Quarterly zebra harvest calendar planning")
  const args = { filePath: skillFile("skill-optimize-guide"), content }
  const id = await before("write", args)
  fs.mkdirSync(path.dirname(args.filePath))
  fs.writeFileSync(args.filePath, content)
  await after("write", args, id)
})

test("bundled skills do not count toward the learned-skill cap (98 learned + 2 bundled is under 100)", async () => {
  for (let i = 0; i < 98; i++) {
    const n = `cap-filler-${i}-${"q".repeat(i % 7)}`
    fs.mkdirSync(path.join(SKILLS, n), { recursive: true })
    fs.writeFileSync(skillFile(n), skill(n, `fillerword${i}alpha beta${i}gamma`))
  }
  // other tests left a few marked skills; remove them so exactly 98 learned remain
  for (const e of fs.readdirSync(SKILLS)) if (!e.startsWith("cap-filler-") && !["optimize-skill", "skill-distiller"].includes(e)) fs.rmSync(path.join(SKILLS, e), { recursive: true })
  const fresh = { filePath: skillFile("fresh-capcheck"), content: skill("fresh-capcheck", "Completely unrelated mango tango") }
  const id = await before("write", fresh) // 98 learned + 2 bundled: under the cap
  fs.mkdirSync(path.dirname(fresh.filePath))
  fs.writeFileSync(fresh.filePath, fresh.content)
  await after("write", fresh, id)
  fs.mkdirSync(path.join(SKILLS, "one-more"), { recursive: true })
  fs.writeFileSync(skillFile("one-more"), skill("one-more", "plum quince"))
  const extra = { filePath: skillFile("extra"), content: skill("extra", "Collect pollen forecasts") }
  await assert.rejects(before("write", extra), { code: "cap" }) // 100 learned: at the cap
})

test("curator_status shows a skill that came back from the archive as active in the same call", async () => {
  const n = "revived-from-archive"
  fs.mkdirSync(path.join(SKILLS, n), { recursive: true })
  fs.writeFileSync(skillFile(n), skill(n, "Used to be archived"))
  const old = new Date(Date.now() - 50 * 86_400_000).toISOString()
  fs.writeFileSync(path.join(STATE, "skill_usage.json"), JSON.stringify({
    _meta: { sessions: {}, nudges: {} },
    [n]: {
      use_count: 0, view_count: 0, patch_count: 0, last_used_at: null, last_viewed_at: old, last_patched_at: null,
      created_at: old, state: "archived", pinned: false, created_by: "agent", absorbed_into: "(deleted)",
    },
  }))
  const out = await hooks.tool.curator_status.execute({}, { sessionID: SID })
  const j = JSON.parse(out.output ?? out)
  assert.equal(j.skills.find((r: any) => r.name === n).state, "active")
  assert.ok(j.archive_candidates.some((c: any) => c.name === n))
})
