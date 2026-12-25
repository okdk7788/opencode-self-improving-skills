import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test, after, beforeEach } from "node:test"
import { DatabaseSync } from "node:sqlite"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "sis-gate-"))
process.env.HOME = home
process.env.SIS_MAX_LEARNED_SKILLS = "2"
const state = await import("../shared.ts")
const loop = () => state.createLoop({ baseDir: home, readMessages: async () => [] })
const file = (id: string) => path.join(state.SKILLS_DIR, id, "SKILL.md")
const skill = (id: string, desc: string, marked = true) =>
  `---\nname: ${id}\ndescription: ${desc}\n${marked ? "metadata:\n  origin: distilled\n" : ""}---\nbody\n`
const write = (id: string, text: string) => {
  fs.mkdirSync(path.dirname(file(id)), { recursive: true })
  fs.writeFileSync(file(id), text)
}
const args = (id: string, content: string) => ({ path: file(id), content })
const patch = (...ids: string[]) => ({ patchText: `*** Begin Patch\n${ids.map(id => `*** Update File: ${file(id)}\n+change`).join("\n")}\n*** End Patch` })
const busy = { name: "SisBlockError", code: "busy" }
const a = "Manage alpine botanical specimens"
const b = "Order sqlite schema migrations by version number"
const c = "Measure seismic wave arrival times by station"
const read = (id: string) => fs.readFileSync(file(id), "utf8")
const fresh = args("eagle", skill("eagle", c))
const gate = path.join(state.STATE_DIR, "new-skill-gate.sqlite")

beforeEach(() => {
  fs.rmSync(state.SKILLS_DIR, { recursive: true, force: true })
  fs.rmSync(state.CANDIDATES_DIR, { recursive: true, force: true })
  state.ensureDirs()
})
after(() => fs.rmSync(home, { recursive: true, force: true }))

test("same-millisecond backups keep separate contents", t => {
  t.mock.method(Date, "now", () => Date.UTC(2026, 0, 1))
  write("alpine", skill("alpine", a))
  const first = state.backupSkill(file("alpine"))!
  write("alpine", skill("alpine", b))
  const second = state.backupSkill(file("alpine"))!
  assert.notEqual(first, second)
  assert.equal(fs.readFileSync(first, "utf8"), skill("alpine", a))
  assert.equal(fs.readFileSync(second, "utf8"), skill("alpine", b))
})

test("a pending creation blocks other creations but not full body-only writes", async t => {
  const first = loop(), other = loop()
  t.after(() => { first.clearPending(); other.clearPending() })
  write("alpine", skill("alpine", a))
  write("crystal", skill("crystal", b, false))
  first.before("write", fresh, "new", "owner")
  first.clearPending("other")
  for (const marked of [true, false]) {
    const contender = args("falcon", skill("falcon", c, marked))
    assert.throws(() => other.before("write", contender, "next", "other"), busy)
  }
  for (const id of ["crystal", "alpine"]) {
    const edit = args(id, read(id) + "More notes\n")
    other.before("write", edit, id, "other")
    write(id, edit.content)
    assert.equal(await other.after("write", edit, id, "other"), null)
    assert.equal(read(id), edit.content)
  }
  write("eagle", fresh.content)
  assert.equal(await first.after("write", fresh, "new", "owner"), null)
  const extra = args("tamarind", skill("tamarind", "Harvest ripe mangoes"))
  assert.throws(() => other.before("write", extra, "cap", "other"), { code: "cap" })
  fs.unlinkSync(file("alpine"))
  other.before("write", extra, "retry", "other")
  write("tamarind", extra.content)
  assert.equal(await other.after("write", extra, "retry", "other"), null)
  assert.equal(read("tamarind"), extra.content)
})

test("body-only edits serialize the same file, not the whole library", async t => {
  const first = loop(), second = loop()
  t.after(() => { first.clearPending(); second.clearPending() })
  write("alpine", skill("alpine", a))
  const body = args("alpine", read("alpine") + "more")
  first.before("write", body, "a", "first")
  assert.throws(() => second.before("write", body, "b", "second"), busy)
  second.before("write", fresh, "c", "second")
  write("alpine", body.content)
  assert.equal(await first.after("write", body, "a", "first"), null)
  assert.equal(read("alpine"), body.content)
  second.before("write", body, "d", "second")
})

test("changing an existing learned description over the cap consumes no slot", async () => {
  write("alpine", skill("alpine", a))
  write("crystal", skill("crystal", b))
  write("eagle", fresh.content)
  assert.equal(state.inventory().filter(row => row.provenance).length, 3)
  const owner = loop()
  const edit = args("alpine", skill("alpine", "Calibrate a spectroscope with neon lamps"))
  owner.before("write", edit, "a", "owner")
  write("alpine", edit.content)
  assert.equal(await owner.after("write", edit, "a", "owner"), null)
  assert.equal(read("alpine"), edit.content)
})

test("failure after valid partial writes restores the entire batch", async () => {
  const owner = loop()
  const old = skill("alpine", a)
  write("alpine", old)
  const edits = patch("alpine")
  owner.before("patch", edits, "a", "owner")
  write("alpine", old + "partial")
  assert.match(String(await owner.after("patch", edits, "a", "owner", { failed: true })), /restored/)
  assert.equal(read("alpine"), old)
  owner.before("write", fresh, "b", "owner")
  write("eagle", fresh.content)
  assert.match(String(await owner.after("write", fresh, "b", "owner", { failed: true })), /moved-to-candidates/)
  assert.equal(fs.existsSync(file("eagle")), false)
})

test("failed quarantine reports the retained file and releases reservations", async t => {
  const owner = loop()
  const dest = path.join(state.CANDIDATES_DIR, "blocked")
  fs.mkdirSync(state.CANDIDATES_DIR, { recursive: true })
  fs.writeFileSync(dest, "occupied")
  const create = args("blocked", skill("blocked", c))
  owner.before("write", create, "a", "owner")
  write("blocked", "invalid")
  const message = await owner.after("write", create, "a", "owner")
  assert.match(String(message), /Rollback failed; file left in place/)
  assert.equal(read("blocked"), "invalid")
  assert.equal(fs.readFileSync(dest, "utf8"), "occupied")
  t.after(() => owner.clearPending())
  owner.before("patch", patch("blocked"), "retry", "owner")
})

test("unrelated moves do not prevent a skill update, but moving the skill is refused", async () => {
  const owner = loop()
  write("alpine", skill("alpine", a))
  const move = (from: string, to: string) => ({ patchText: `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n@@\n-old\n+new\n*** Update File: ${file("alpine")}\n+note\n*** End Patch` })
  const edit = move("old.md", "new.md")
  owner.before("patch", edit, "a", "owner")
  write("alpine", read("alpine") + "note")
  assert.equal(await owner.after("patch", edit, "a", "owner"), null)
  for (const other of [move(file("alpine"), "new.md"), move("old.md", file("alpine"))]) {
    assert.throws(() => owner.before("patch", other, "b", "owner"), /moves/)
  }
})

test("a later precheck failure leaves no backup of an earlier target", () => {
  const owner = loop()
  write("amber", skill("amber", a))
  const invalid = { patchText: patch("amber").patchText.replace("*** End Patch", `*** Add File: ${file("zebra")}\n+invalid\n*** End Patch`) }
  assert.throws(() => owner.before("patch", invalid, "abort", "owner"), { code: "validation" })
  assert.equal(fs.readdirSync(state.BACKUP_DIR).some(name => name.startsWith("amber.")), false)
})

test("partial edits reserve inventory before host writes, not after them", async t => {
  const first = loop(), other = loop()
  t.after(() => { first.clearPending(); other.clearPending() })
  const original = skill("alpine", a)
  write("alpine", original)
  const db = new DatabaseSync(gate)
  try {
    db.exec("BEGIN IMMEDIATE")
    assert.throws(() => first.before("patch", patch("alpine"), "a", "owner"), busy)
    assert.equal(read("alpine"), original)
  } finally { db.close() }
  first.before("patch", patch("alpine"), "b", "owner")
  assert.throws(() => other.before("write", fresh, "c", "other"), busy)
  assert.equal(await first.after("patch", patch("alpine"), "b", "owner", { failed: true }), null)
  assert.equal(read("alpine"), original)
  other.before("write", fresh, "d", "other")
})

for (const failed of [true, false]) {
  test(`a failed validation releases both locks and preserves new content (tool failure: ${failed})`, async t => {
    const first = loop(), other = loop()
    t.after(() => { first.clearPending(); other.clearPending() })
    first.before("write", fresh, "a", "owner")
    assert.throws(() => other.before("write", args("different", skill("different", b)), "b", "other"), busy)
    write("eagle", "invalid")
    assert.match(String(await first.after("write", fresh, "a", "owner", { failed })), /moved-to-candidates/)
    assert.equal(fs.existsSync(file("eagle")), false)
    assert.equal(fs.readFileSync(path.join(state.CANDIDATES_DIR, "eagle/SKILL.md"), "utf8"), "invalid")
    other.before("write", fresh, "retry", "other")
  })
}

for (const last of [b, c]) {
  test(`a duplicate in one update rolls back the entire managed batch: ${last}`, async () => {
    const owner = loop()
    const start = { alpine: skill("alpine", a), crystal: skill("crystal", b), eagle: skill("eagle", c) }
    for (const [id, text] of Object.entries(start)) write(id, text)
    const edits = patch("alpine", "crystal")
    const counts = state.loadUsage()
    owner.before("patch", edits, "batch", "owner")
    write("alpine", skill("alpine", last === b ? "Photograph planets at twilight" : b))
    write("crystal", skill("crystal", last === b ? "Photograph planets at twilight" : c))
    assert.match(String(await owner.after("patch", edits, "batch", "owner")), /Rollback outcome: restored/)
    for (const [id, text] of Object.entries(start)) assert.equal(read(id), text)
    assert.deepEqual(state.loadUsage(), counts)
  })
}

test("marker-only partial promotion at capacity rolls back even on a failed tool call", async () => {
  const owner = loop()
  write("alpine", skill("alpine", a))
  write("crystal", skill("crystal", b))
  const original = skill("eagle", c, false)
  write("eagle", original)
  const edit = patch("eagle")
  owner.before("patch", edit, "a", "owner")
  write("eagle", fresh.content)
  assert.match(String(await owner.after("patch", edit, "a", "owner", { failed: true })), /\[cap\].*restored/s)
  assert.equal(read("eagle"), original)
})

test("unexpected host output cannot change the catalog without a reservation", async () => {
  const owner = loop()
  write("alpine", skill("alpine", a, false))
  const edit = args("alpine", read("alpine") + "notes\n")
  const original = read("alpine")
  owner.before("write", edit, "a", "owner")
  write("alpine", skill("alpine", c))
  assert.match(String(await owner.after("write", edit, "a", "owner")), /restored/)
  assert.equal(read("alpine"), original)
})

test("unreadable inventory reports unknown capacity without allowing a new learned entry", async () => {
  const owner = loop()
  fs.mkdirSync(file("invalid"), { recursive: true })
  const result = JSON.parse(await owner.distillSkill({}, "s"))
  assert.equal(result.error, "inventory_unavailable")
  assert.equal(result.library.learned, null)
  assert.throws(() => owner.before("write", fresh, "invalid", "s"), { code: "unavailable" })
})

test("missing after keeps valid changes without claiming success", async () => {
  const owner = loop()
  write("alpine", skill("alpine", a))
  const before = state.loadUsage()
  owner.before("patch", patch("alpine"), "edit", "owner")
  const valid = read("alpine") + "finished"
  write("alpine", valid)
  await owner.idle("owner")
  assert.equal(read("alpine"), valid)
  owner.before("write", fresh, "create", "owner")
  write("eagle", fresh.content)
  owner.clearPending()
  assert.equal(read("eagle"), fresh.content)
  assert.deepEqual(state.loadUsage(), before)
})

test("a second backup failure does not rotate or retain the first backup", () => {
  const owner = loop()
  // The directory component fits, but the timestamped backup name exceeds NAME_MAX.
  const long = "z".repeat(240)
  write("amber", skill("amber", a))
  write(long, skill("legacy", b))
  for (let i = 0; i < 10; ++i) fs.writeFileSync(path.join(state.BACKUP_DIR, `amber.20251201T00000${i}Z.SKILL.md`), `history ${i}`)
  const backups = () => fs.readdirSync(state.BACKUP_DIR).filter(name => name.startsWith("amber.")).sort()
  const original = backups()
  assert.throws(() => owner.before("patch", patch("amber", long), "edit", "owner"), /Cannot back up/)
  assert.deepEqual(backups(), original)
  owner.before("patch", patch("amber"), "retry", "owner")
  owner.clearPending()
  assert.equal(backups().length, 10)
})

test("an interrupted session checks its own pending files before releasing locks", async t => {
  const owner = loop(), next = loop()
  t.after(() => { owner.clearPending(); next.clearPending() })
  write("alpine", skill("alpine", a))
  const edits = patch("alpine")
  owner.before("patch", edits, "same", "one")
  write("alpine", "broken")
  assert.match(String(await owner.after("patch", edits, "same", "two")), /Unverified/)
  assert.equal(read("alpine"), "broken")
  await owner.idle("two")
  assert.throws(() => next.before("write", fresh, "create", "two"), busy)
  await owner.idle("one")
  assert.equal(read("alpine"), skill("alpine", a))
  next.before("patch", edits, "retry", "two")
})

test("a replaced target is left for inspection and releases both locks", async t => {
  const owner = loop()
  t.after(() => owner.clearPending())
  write("alpine", skill("alpine", a))
  write("crystal", skill("crystal", c))
  const edit = patch("alpine")
  owner.before("patch", edit, "a", "owner")
  fs.unlinkSync(file("alpine"))
  const note = path.join(home, "note.md")
  const noteText = skill("alpine", c)
  fs.writeFileSync(note, noteText)
  fs.symlinkSync(note, file("alpine"))
  const message = await owner.after("patch", edit, "a", "owner")
  assert.equal(fs.readFileSync(note, "utf8"), noteText)
  assert.match(String(message), /linked/)
  fs.unlinkSync(file("alpine"))
  write("alpine", skill("alpine", a))
  owner.before("patch", edit, "b", "owner")
})
