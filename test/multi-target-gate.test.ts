import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import test, { after } from "node:test"
import { DatabaseSync } from "node:sqlite"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "sis-multi-target-gate-"))
process.env.HOME = home
process.env.SIS_MAX_LEARNED_SKILLS = "100"
const state = await import("../shared.ts")
after(() => fs.rmSync(home, { recursive: true, force: true }))

const skill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  origin: distilled\n---\nbody\n`

function add(pathname: string, content: string): string {
  return `*** Add File: ${pathname}\n${content.split("\n").map(line => `+${line}`).join("\n")}`
}

test("same-path multiple updates remain supported", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const file = path.join(state.SKILLS_DIR, "repeated-edit-target", "SKILL.md")
  const original = skill("repeated-edit-target", "Inspect vineyard soil moisture readings")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  const patchText = `*** Begin Patch\n*** Update File: ${file}\n+first update\n*** Update File: ${file}\n+second update\n*** End Patch`
  const args = { patchText }
  loop.before("apply_patch", args, "same-path-updates", "same-path-updates-session")
  fs.writeFileSync(file, original + "first update\nsecond update\n")
  assert.equal(await loop.after("apply_patch", args, "same-path-updates", "same-path-updates-session"), null)
  assert.equal(fs.readFileSync(file, "utf8"), original + "first update\nsecond update\n")
})

test("one patch cannot add two near-duplicate new skills from the same pre-patch inventory", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const first = path.join(state.SKILLS_DIR, "alpha-tool", "SKILL.md")
  const second = path.join(state.SKILLS_DIR, "beta-tool", "SKILL.md")
  const description = "Use when ordering sqlite schema migrations by version number"
  const patchText = `*** Begin Patch\n${add(first, skill("alpha-tool", description))}\n${add(second, skill("beta-tool", description))}\n*** End Patch`

  assert.throws(
    () => loop.before("apply_patch", { patchText }, "multi-duplicate", "multi-duplicate-session"),
    { code: "duplicate", message: /alpha-tool.*description/ },
  )
  assert.equal(fs.readFileSync(path.join(state.CANDIDATES_DIR, "beta-tool/SKILL.md"), "utf8"), skill("beta-tool", description))
})

test("distinct new skills in one patch pass the duplicate gate", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const first = path.join(state.SKILLS_DIR, "astronomy-observation-notes", "SKILL.md")
  const second = path.join(state.SKILLS_DIR, "ceramic-glaze-testing", "SKILL.md")
  const firstContent = skill("astronomy-observation-notes", "Record stellar observations with calibrated photometry")
  const secondContent = skill("ceramic-glaze-testing", "Measure glaze viscosity and kiln firing curves")
  const patchText = `*** Begin Patch\n${add(first, firstContent)}\n${add(second, secondContent)}\n*** End Patch`
  const args = { patchText }

  loop.before("apply_patch", args, "multi-positive", "multi-positive-session")
  fs.mkdirSync(path.dirname(first), { recursive: true })
  fs.mkdirSync(path.dirname(second), { recursive: true })
  fs.writeFileSync(first, firstContent)
  fs.writeFileSync(second, secondContent)
  assert.equal(await loop.after("apply_patch", args, "multi-positive", "multi-positive-session"), null)
  assert.equal(fs.readFileSync(first, "utf8"), firstContent)
  assert.equal(fs.readFileSync(second, "utf8"), secondContent)
})

test("existence changes after preflight are rejected in both directions", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const name = "race-window-skill"
  const file = path.join(state.SKILLS_DIR, name, "SKILL.md")
  const content = skill(name, "Analyze volcanic ash particle distribution")
  fs.mkdirSync(path.dirname(file), { recursive: true })

  fs.writeFileSync(file, content)
  assert.throws(() => state.precheckContent(file, content, [], true), /raced with another creator/)
  fs.rmSync(file)
  assert.throws(() => state.precheckContent(file, content, [], false), /raced with another creator/)

  const absent = path.join(state.SKILLS_DIR, "appears-during-precheck", "SKILL.md")
  let checks = 0
  const exists = (pathname: string) => {
    const present = fs.existsSync(pathname)
    if (pathname === absent && checks++ === 1) {
      fs.mkdirSync(path.dirname(absent), { recursive: true })
      fs.writeFileSync(absent, skill("appears-during-precheck", "Existing file from external writer"))
      return present
    }
    return present
  }
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [], exists })
  assert.throws(() => loop.before("write", { filePath: absent, content: skill("appears-during-precheck", "Try to overwrite from host") }, "hook-race-between-snapshot", "hook-race-between-snapshot-session"), /raced with another creator/)
  assert.equal(fs.readFileSync(absent, "utf8"), skill("appears-during-precheck", "Existing file from external writer"))
})

test("an unmarked new skill does not consume learned-skill capacity in the same patch", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  for (let i = 0; i < 99; i++) {
    const name = `learned-${i}`
    const file = path.join(state.SKILLS_DIR, name, "SKILL.md")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, skill(name, `Distinct existing subject ${i} qzx`))
  }
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const notePath = path.join(state.SKILLS_DIR, "aaa-user-note", "SKILL.md")
  const learnedPath = path.join(state.SKILLS_DIR, "zzz-workflow", "SKILL.md")
  const note = skill("aaa-user-note", "Archive lunar observation notes by telescope").replace("metadata:\n  origin: distilled\n", "")
  const learned = skill("zzz-workflow", "Analyze seismic wave arrival times by station")
  const patchText = `*** Begin Patch\n${add(notePath, note)}\n${add(learnedPath, learned)}\n*** End Patch`
  const args = { patchText }

  loop.before("apply_patch", args, "unmarked-plus-learned", "unmarked-plus-learned-session")
  fs.mkdirSync(path.dirname(notePath), { recursive: true })
  fs.mkdirSync(path.dirname(learnedPath), { recursive: true })
  fs.writeFileSync(notePath, note)
  fs.writeFileSync(learnedPath, learned)
  assert.equal(await loop.after("apply_patch", args, "unmarked-plus-learned", "unmarked-plus-learned-session"), null)
  assert.equal(fs.readFileSync(learnedPath, "utf8"), learned)
})

test("marked new plus an explicit update to an existing user skill must be split", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "z-user", "SKILL.md")
  const old = skill("z-user", "Manage alpine botanical records").replace("metadata:\n  origin: distilled\n", "")
  const desc = "Use when ordering sqlite schema migrations by version number"
  const fresh = path.join(state.SKILLS_DIR, "a-learned", "SKILL.md")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, old)
  const patchText = `*** Begin Patch\n${add(fresh, skill("a-learned", desc))}\n*** Update File: ${existing}\n+replacement\n*** End Patch`
  const args = { patchText }
  assert.throws(() => loop.before("apply_patch", args, "marked-plus-user-update", "marked-plus-user-update-session"), /split the edits/)
  assert.equal(fs.readFileSync(existing, "utf8"), old)
  assert.deepEqual(fs.readdirSync(state.BACKUP_DIR).filter(item => item.startsWith("z-user.")), [])
})

test("mixed provenance duplicates are checked in both sorted path orders", () => {
  const description = "Use when ordering sqlite schema migrations by version number"
  for (const [marked, user] of [["alpha", "zebra"], ["zebra", "alpha"]]) {
    const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
    const first = add(path.join(state.SKILLS_DIR, marked, "SKILL.md"), skill(marked, description))
    const note = skill(user, description).replace("metadata:\n  origin: distilled\n", "")
    const second = add(path.join(state.SKILLS_DIR, user, "SKILL.md"), note)
    const patchText = `*** Begin Patch\n${first}\n${second}\n*** End Patch`
    assert.throws(() => loop.before("apply_patch", { patchText }, "mixed", "session"), { code: "duplicate" })
    assert.equal(fs.readFileSync(path.join(state.CANDIDATES_DIR, marked, "SKILL.md"), "utf8"), skill(marked, description))
  }
})

test("unmarked new skill can be added alongside an existing update", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "existing-tool", "SKILL.md")
  const original = skill("existing-tool", "Manage botanical sample catalogs")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, original)
  const fresh = path.join(state.SKILLS_DIR, "fresh-user-note", "SKILL.md")
  const unmarked = skill("fresh-user-note", "Archive lunar observation notes by telescope").replace("metadata:\n  origin: distilled\n", "")
  const patchText = `*** Begin Patch\n*** Update File: ${existing}\n+replacement\n${add(fresh, unmarked)}\n*** End Patch`
  const args = { patchText }
  loop.before("apply_patch", args, "unmarked-plus-update", "unmarked-plus-update-session")
  fs.writeFileSync(existing, original + "replacement\n")
  fs.mkdirSync(path.dirname(fresh), { recursive: true })
  fs.writeFileSync(fresh, unmarked)
  assert.equal(await loop.after("apply_patch", args, "unmarked-plus-update", "unmarked-plus-update-session"), null)
  assert.equal(fs.readFileSync(fresh, "utf8"), unmarked)
})

test("inventory ignores non-directory entries in the skill catalog", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  fs.writeFileSync(path.join(state.SKILLS_DIR, "README.md"), "catalog note")
  fs.writeFileSync(path.join(state.SKILLS_DIR, "orphan.txt"), "not a skill")
  assert.doesNotThrow(() => state.inventory())
  assert.deepEqual(state.inventory(), [])
})

test("existing marked skill body-only write is not duplicate-gated", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "body-edit-skill", "SKILL.md")
  const old = skill("body-edit-skill", "Manage alpine botanical records")
  const other = skill("other-body-skill", "Manage alpine botanical records")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, old)
  const otherPath = path.join(state.SKILLS_DIR, "other-body-skill", "SKILL.md")
  fs.mkdirSync(path.dirname(otherPath), { recursive: true })
  fs.writeFileSync(otherPath, other)
  const updated = old + "\nbody-only revision\n"
  loop.before("write", { filePath: existing, content: updated }, "body-only-write", "body-only-write-session")
  fs.writeFileSync(existing, updated)
  assert.equal(await loop.after("write", { filePath: existing, content: updated }, "body-only-write", "body-only-write-session"), null)
  assert.equal(fs.readFileSync(existing, "utf8"), updated)
})

test("a full body edit preserves the user activity timestamp semantics of provenance-only skills", async () => {
  const owner = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const file = path.join(state.SKILLS_DIR, "citrine", "SKILL.md")
  const original = skill("citrine", "Measure gemstone density").replace("origin: distilled", "provenance: self-improving-skills")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  const args = { path: file, content: original + "more" }
  owner.before("write", args, "user-edit", "owner")
  fs.writeFileSync(file, args.content)
  assert.equal(await owner.after("write", args, "user-edit", "owner"), null)
  assert.ok(state.loadUsage().citrine?.last_user_patched_at)
})

test("a partial body edit preserves an unmarked skill", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const file = path.join(state.SKILLS_DIR, "existing-user-tool", "SKILL.md")
  const original = skill("existing-user-tool", "Catalog public garden seed varieties").replace("metadata:\n  origin: distilled\n", "")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  const patchText = `*** Begin Patch\n*** Update File: ${file}\n+reviewed\n*** End Patch`
  const args = { patchText }
  loop.before("apply_patch", args, "edit-unmarked", "edit-unmarked-session")
  fs.writeFileSync(file, original + "reviewed\n")
  assert.equal(await loop.after("apply_patch", args, "edit-unmarked", "edit-unmarked-session"), null)
  assert.equal(fs.readFileSync(file, "utf8"), original + "reviewed\n")
})

test("existing unmarked skill cannot become learned when library cap is full", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  for (let i = 0; i < 100; i++) {
    const name = `learned-${i}`
    const file = path.join(state.SKILLS_DIR, name, "SKILL.md")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, skill(name, `Unique existing learned topic ${i} abcd`))
  }
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const file = path.join(state.SKILLS_DIR, "existing-user-tool", "SKILL.md")
  const original = skill("existing-user-tool", "Catalog public garden seed varieties").replace("metadata:\n  origin: distilled\n", "")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  const marked = original.replace("---\n", "---\nmetadata:\n  origin: distilled\n")
  assert.throws(() => loop.before("write", { filePath: file, content: marked }, "promote-unmarked", "promote-unmarked-session"), { code: "cap", message: /100\/100/ })
  assert.equal(fs.readFileSync(file, "utf8"), original)
})

test("post-write similarity verification fails closed when inventory is unreadable", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "old-marked-skill", "SKILL.md")
  const old = skill("old-marked-skill", "Manage alpine botanical records")
  const duplicate = skill("old-marked-skill", "Use when ordering sqlite schema migrations by version number")
  const other = skill("other-marked-skill", "Use when ordering sqlite schema migrations by version number")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, old)
  const otherPath = path.join(state.SKILLS_DIR, "other-marked-skill", "SKILL.md")
  fs.mkdirSync(path.dirname(otherPath), { recursive: true })
  fs.writeFileSync(otherPath, other)
  const args = { patchText: `*** Begin Patch\n*** Update File: ${existing}\n+replacement\n*** End Patch` }
  loop.before("apply_patch", args, "inventory-read-failure", "inventory-read-failure-session")
  fs.writeFileSync(existing, duplicate)
  fs.mkdirSync(path.join(state.SKILLS_DIR, "unreadable/SKILL.md"), { recursive: true })
  try {
    const result = await loop.after("apply_patch", args, "inventory-read-failure", "inventory-read-failure-session")
    assert.match(String(result), /Could not verify skill similarity/)
    assert.equal(fs.readFileSync(existing, "utf8"), old)
  } finally {
    fs.rmSync(path.join(state.SKILLS_DIR, "unreadable"), { recursive: true })
  }
})

test("duplicate recheck reports when rollback cannot restore an existing skill", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "old-marked-skill", "SKILL.md")
  const old = skill("old-marked-skill", "Manage alpine botanical records")
  const duplicate = skill("old-marked-skill", "Use when ordering sqlite schema migrations by version number")
  const other = skill("other-marked-skill", "Use when ordering sqlite schema migrations by version number")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, old)
  const otherPath = path.join(state.SKILLS_DIR, "other-marked-skill", "SKILL.md")
  fs.mkdirSync(path.dirname(otherPath), { recursive: true })
  fs.writeFileSync(otherPath, other)
  const args = { patchText: `*** Begin Patch\n*** Update File: ${existing}\n+replacement\n*** End Patch` }
  loop.before("apply_patch", args, "failed-rollback", "failed-rollback-session")
  fs.writeFileSync(existing, duplicate)
  const before = fs.readdirSync(state.BACKUP_DIR).filter(name => name.startsWith("old-marked-skill."))
  for (const name of before) fs.unlinkSync(path.join(state.BACKUP_DIR, name))
  const result = await loop.after("apply_patch", args, "failed-rollback", "failed-rollback-session")
  assert.match(String(result), /Rollback failed; file left in place/)
  assert.equal(fs.readFileSync(existing, "utf8"), duplicate)
})

test("partial patch of existing marked skill is duplicate-checked after host write", async () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "old-marked-skill", "SKILL.md")
  const old = skill("old-marked-skill", "Manage alpine botanical records")
  const duplicate = skill("old-marked-skill", "Use when ordering sqlite schema migrations by version number")
  const other = skill("other-marked-skill", "Use when ordering sqlite schema migrations by version number")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, old)
  const otherPath = path.join(state.SKILLS_DIR, "other-marked-skill", "SKILL.md")
  fs.mkdirSync(path.dirname(otherPath), { recursive: true })
  fs.writeFileSync(otherPath, other)
  const patchText = `*** Begin Patch\n*** Update File: ${existing}\n+replacement\n*** End Patch`
  loop.before("apply_patch", { patchText }, "partial-marked-duplicate", "partial-marked-duplicate-session")
  fs.writeFileSync(existing, duplicate)
  const result = await loop.after("apply_patch", { patchText }, "partial-marked-duplicate", "partial-marked-duplicate-session")
  assert.match(String(result), /\[duplicate\].*other-marked-skill/)
  assert.equal(fs.readFileSync(existing, "utf8"), old)
})

test("existing marked skill update cannot introduce a duplicate description", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "old-marked-skill", "SKILL.md")
  const old = skill("old-marked-skill", "Manage alpine botanical records")
  const duplicate = skill("old-marked-skill", "Use when ordering sqlite schema migrations by version number")
  const other = skill("other-marked-skill", "Use when ordering sqlite schema migrations by version number")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, old)
  const otherPath = path.join(state.SKILLS_DIR, "other-marked-skill", "SKILL.md")
  fs.mkdirSync(path.dirname(otherPath), { recursive: true })
  fs.writeFileSync(otherPath, other)
  for (const content of [duplicate, duplicate.replace("metadata:\n  origin: distilled\n", "")]) {
    assert.throws(() => loop.before("write", { filePath: existing, content }, "marked-update-duplicate", "marked-update-duplicate-session"), { code: "duplicate" })
  }
  assert.equal(fs.readFileSync(path.join(state.CANDIDATES_DIR, "old-marked-skill/SKILL.md"), "utf8"), duplicate)
  assert.equal(fs.readFileSync(existing, "utf8"), old)
})

test("same patch promotion is rejected before a new learned skill is written", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const promotedPath = path.join(state.SKILLS_DIR, "old-user-skill", "SKILL.md")
  const old = skill("old-user-skill", "Manage alpine botanical records").replace("metadata:\n  origin: distilled\n", "")
  const desc = "Use when ordering sqlite schema migrations by version number"
  const newPath = path.join(state.SKILLS_DIR, "new-learned-skill", "SKILL.md")
  fs.mkdirSync(path.dirname(promotedPath), { recursive: true })
  fs.writeFileSync(promotedPath, old)
  const patchText = `*** Begin Patch\n*** Update File: ${promotedPath}\n+metadata:\n+  origin: distilled\n+description: ${desc}\n${add(newPath, skill("new-learned-skill", desc))}\n*** End Patch`
  const args = { patchText }
  assert.throws(() => loop.before("apply_patch", args, "promotion-plus-add", "promotion-plus-add-session"), /split the edits/)
  assert.equal(fs.readFileSync(promotedPath, "utf8"), old)
  assert.equal(fs.existsSync(newPath), false)
})

test("new-skill gate rejects a patch that also updates a managed skill", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const existing = path.join(state.SKILLS_DIR, "existing-tool", "SKILL.md")
  fs.mkdirSync(path.dirname(existing), { recursive: true })
  fs.writeFileSync(existing, skill("existing-tool", "Manage botanical sample catalogs"))
  const fresh = path.join(state.SKILLS_DIR, "fresh-tool", "SKILL.md")
  const patchText = `*** Begin Patch\n*** Update File: ${existing}\n+replacement\n${add(fresh, skill("fresh-tool", "Manage botanical sample catalogs"))}\n*** End Patch`
  assert.throws(() => loop.before("apply_patch", { patchText }, "mixed-update-add", "mixed-update-add-session"), /split the edits/)
  assert.equal(fs.readFileSync(existing, "utf8"), skill("existing-tool", "Manage botanical sample catalogs"))
  assert.equal(fs.existsSync(fresh), false)
})

for (const op of ["Update", "Add"]) {
  test(`${op} File cannot overwrite a file that appeared after the initial observation`, t => {
    state.ensureDirs()
    const id = `late-${op.toLowerCase()}`
    const file = path.join(state.SKILLS_DIR, id, "SKILL.md")
    const original = skill(id, "External catalog entry")
    let observed = false
    const loop = state.createLoop({ baseDir: home, readMessages: async () => [], exists: pathname => {
      if (!observed && pathname === file) {
        observed = true
        assert.equal(fs.existsSync(file), false)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, original)
        return false
      }
      return fs.existsSync(pathname)
    } })
    t.after(() => loop.clearPending())
    const header = op === "Update" ? `*** Update File: ${file}\n+changed` : add(file, skill(id, "Altered by host"))
    const patchText = `*** Begin Patch\n${header}\n*** End Patch`
    assert.throws(() => loop.before("apply_patch", { patchText }, "race", "owner"), { code: op === "Update" ? "missing" : "race" })
    assert.equal(fs.readFileSync(file, "utf8"), original)
    loop.before("edit", { path: file }, "retry", "owner")
  })
}

test("add over an existing managed path is rejected", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const file = path.join(state.SKILLS_DIR, "already-there", "SKILL.md")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = skill("already-there", "Index archived botanical records")
  fs.writeFileSync(file, original)
  const replacement = skill("already-there", "Replace archived botanical records")
  const patchText = `*** Begin Patch\n${add(file, replacement)}\n*** End Patch`
  assert.throws(() => loop.before("apply_patch", { patchText }, "add-existing", "add-existing-session"), /over an existing file/)
  assert.equal(fs.readFileSync(file, "utf8"), original)
})

test("duplicate managed paths in one patch are rejected before gate acquisition", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const file = path.join(state.SKILLS_DIR, "duplicate-path", "SKILL.md")
  const text = skill("duplicate-path", "Classify meteorite samples by nickel ratio")
  const patchText = `*** Begin Patch\n${add(file, text)}\n*** Update File: ${file}\n+another line\n*** End Patch`
  const gate = new DatabaseSync(path.join(state.STATE_DIR, "new-skill-gate.sqlite"))
  try {
    gate.exec("BEGIN IMMEDIATE")
    assert.throws(() => loop.before("apply_patch", { patchText }, "duplicate-path", "duplicate-path-session"), { code: "duplicate_path" })
  } finally { gate.close() }
  const other = path.join(state.SKILLS_DIR, "after-duplicate", "SKILL.md")
  const otherText = skill("after-duplicate", "Estimate river discharge from acoustic Doppler profiles")
  assert.doesNotThrow(() => loop.before("write", { filePath: other, content: otherText }, "after-duplicate", "after-duplicate-session"))
  loop.clearPending()
})

test("one patch cannot exceed the learned-skill cap with multiple new skills", () => {
  state.ensureDirs()
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.mkdirSync(state.SKILLS_DIR, { recursive: true })
  for (let i = 0; i < 99; i++) {
    const name = `existing-${i}`
    const file = path.join(state.SKILLS_DIR, name, "SKILL.md")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, skill(name, `Distinct existing topic ${i} zeta`))
  }
  const loop = state.createLoop({ baseDir: home, readMessages: async () => [] })
  const first = path.join(state.SKILLS_DIR, "new-one", "SKILL.md")
  const second = path.join(state.SKILLS_DIR, "new-two", "SKILL.md")
  const patchText = `*** Begin Patch\n${add(first, skill("new-one", "Measure crystal lattice constants from diffraction images"))}\n${add(second, skill("new-two", "Estimate river discharge from acoustic Doppler profiles"))}\n*** End Patch`
  assert.equal(state.inventory().filter(entry => entry.provenance).length, 99)
  assert.throws(
    () => loop.before("apply_patch", { patchText }, "multi-cap", "multi-cap-session"),
    { code: "cap", message: /100\/100/ },
  )
  assert.equal(fs.readFileSync(path.join(state.CANDIDATES_DIR, "new-two/SKILL.md"), "utf8"), skill("new-two", "Estimate river discharge from acoustic Doppler profiles"))
})
