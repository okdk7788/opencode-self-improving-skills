import test, { after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "sis-v2-test-"))
process.env.HOME = tmpHome
after(() => fs.rmSync(tmpHome, { recursive: true, force: true }))

const { createV2Plugin } = await import("../index-v2.ts")

function makeCtx() {
  const sessionHooks: Record<string, Function> = {}
  const toolHooks: Record<string, Function> = {}
  let transform: Function | null = null
  const ctx: any = {
    location: { directory: process.cwd() },
    session: {
      hook: async (name: string, cb: Function) => { sessionHooks[name] = cb; return { dispose: async () => {} } },
      context: async () => [],
    },
    tool: {
      hook: async (name: string, cb: Function) => { toolHooks[name] = cb; return { dispose: async () => {} } },
      transform: async (cb: Function) => { transform = cb; return { dispose: async () => {} } },
    },
  }
  return { ctx, sessionHooks, toolHooks, getTransform: () => transform }
}

test("v2 adapter registers context/step/tool/idle hooks plus custom tools", async () => {
  const { ctx, sessionHooks, toolHooks, getTransform } = makeCtx()
  const plugin = createV2Plugin()
  const dispose = await plugin.setup(ctx)
  assert.equal(typeof dispose, "function")
  assert.ok(sessionHooks["context"])
  assert.ok(sessionHooks["experimental.step"])
  assert.ok(sessionHooks["experimental.idle"])
  assert.ok(toolHooks["execute.before"])
  assert.ok(toolHooks["execute.after"])

  const added: string[] = []
  const options: any[] = []
  getTransform()!({ add: (t: any) => { added.push(t.name); options.push(t.options) } })
  assert.deepEqual(added.sort(), ["curator_status", "distill_skill", "evolution_status", "mark_skill_optimized", "optimize_skill", "report_skill_correction"])
  // Registered as direct tools, not only inside V2 Code Mode.
  assert.ok(options.every((o) => o?.codemode === false))

  const req = { sessionID: "s1", system: [] as any[] }
  await sessionHooks["context"](req)
  assert.ok(req.system.some((p) => p.type === "text" && String(p.text).includes("self-improving-skills")))
  await dispose?.()
})

test("v2 execute.before blocks invalid skill content", async () => {
  const { ctx, toolHooks } = makeCtx()
  const plugin = createV2Plugin()
  await plugin.setup(ctx)
  const badPath = path.join(tmpHome, ".config/opencode/skills/__bad/SKILL.md")
  fs.mkdirSync(path.dirname(badPath), { recursive: true })
  const input = {
    tool: "write",
    id: "call-1",
    sessionID: "s1",
    input: { filePath: badPath, content: `---\nname: __bad\ndescription: ${"x".repeat(400)}\n---\nbody` },
  }
  let blocked = false
  try { await toolHooks["execute.before"](input) } catch (err: any) { blocked = /description|SKILL.md/.test(String(err?.message ?? err)) }
  assert.equal(blocked, true)
  assert.equal(fs.existsSync(badPath), false, "blocked content must not be written by the plugin")
})

test("V2 patch checks the batch and reports a rollback even without an error object", async t => {
  const { ctx, toolHooks } = makeCtx()
  const dispose = await createV2Plugin().setup(ctx)
  t.after(async () => { await dispose?.() })
  const file = (id: string) => path.join(tmpHome, ".config/opencode/skills", id, "SKILL.md")
  const skill = (id: string) => `---\nname: ${id}\ndescription: Analyze satellite imaging quality\nmetadata:\n  origin: distilled\n---\nbody\n`
  const add = (id: string) => `*** Add File: ${file(id)}\n${skill(id).split("\n").map(line => "+" + line).join("\n")}`
  const call = { tool: "patch", sessionID: "session-test", id: "patch", input: { patch: `*** Begin Patch\n${add("galaxy")}\n${add("optics")}\n*** End Patch` } }
  assert.throws(() => toolHooks["execute.before"](call), { name: "SisBlockError", code: "duplicate" })
  const valid = { ...call, input: { patch: `*** Begin Patch\n${add("galaxy")}\n*** End Patch` } }
  await toolHooks["execute.before"](valid)
  fs.mkdirSync(path.dirname(file("galaxy")), { recursive: true })
  fs.writeFileSync(file("galaxy"), "invalid")
  const failed: any = { ...valid, status: "error" }
  await toolHooks["execute.after"](failed)
  assert.match(failed.error.message, /moved-to-candidates/)
  assert.equal(fs.existsSync(file("galaxy")), false)
  await toolHooks["execute.before"](valid)
  fs.writeFileSync(file("galaxy"), "invalid again")
  const cause = new Error("partial write")
  const event = { ...valid, status: "error", error: cause }
  await toolHooks["execute.after"](event)
  assert.equal(event.error, cause)
  assert.match(cause.message, /partial write[\s\S]*moved-to-candidates/)
  const frozen = Object.freeze(new TypeError("incomplete"))
  for (const error of [frozen, "incomplete"]) {
    await toolHooks["execute.before"](valid)
    fs.writeFileSync(file("galaxy"), skill("galaxy"))
    const interrupted: any = { ...valid, status: "failed", error }
    await toolHooks["execute.after"](interrupted)
    assert.match(interrupted.error.message, /incomplete[\s\S]*moved-to-candidates/)
    if (error === frozen) {
      assert.equal(interrupted.error.stack, frozen.stack)
      assert.equal(interrupted.error.name, frozen.name)
    }
  }
})

test("v2 idle records failure outcomes from V2 tool state", async () => {
  const { ctx, sessionHooks } = makeCtx()
  ctx.session.context = async () => [
    { type: "assistant", content: [{ type: "tool", state: { status: "error", error: { message: "boom" } } }] },
  ]
  const { getSessionState, updateSessionState, loadOutcomes } = await import("../shared.ts")
  const sid = "s-fail"
  updateSessionState(sid, { skills_used: ["demo-skill"], outcome_recorded: false })
  const plugin = createV2Plugin()
  await plugin.setup(ctx)
  await sessionHooks["experimental.idle"]({ sessionID: sid, background: [] })
  const o = loadOutcomes().skills["demo-skill"]
  assert.equal(o?.fail, 1)
  assert.equal(o?.ok ?? 0, 0)
  assert.equal(getSessionState(sid).outcome_recorded, true)
})

test("v2 execute.after replaces success in both channels after rollback", async () => {
  const { ctx, toolHooks } = makeCtx()
  const plugin = createV2Plugin()
  await plugin.setup(ctx)
  const dir = path.join(tmpHome, ".config/opencode/skills/demo")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "SKILL.md")
  const original = "---\nname: demo\ndescription: short\n---\nbody\n"
  fs.writeFileSync(file, original)
  const beforeInput = { tool: "write", id: "call-2", sessionID: "s1", input: { path: file } }
  await toolHooks["execute.before"](beforeInput)
  fs.writeFileSync(file, `---\nname: demo\ndescription: ${"x".repeat(400)}\n---\nbody\n`)
  // V2 result fields are readonly: the hook must replace the result object,
  // which the host copies back, instead of writing into it.
  const result = Object.freeze({ output: "written", content: [{ type: "text", text: "written" }] })
  const afterInput: any = { ...beforeInput, status: "completed", result }
  await toolHooks["execute.after"](afterInput)
  assert.notEqual(afterInput.result, result)
  assert.equal(result.output, "written")
  assert.match(afterInput.result.output, /Rollback outcome: restored/)
  assert.doesNotMatch(afterInput.result.output, /written/)
  assert.deepEqual(afterInput.result.content, [{ type: "text", text: afterInput.result.output }])
  assert.equal(fs.readFileSync(file, "utf-8"), original)
})

test("v2 skill calls (input.id) are recorded and scored at idle", async () => {
  const { ctx, sessionHooks, toolHooks } = makeCtx()
  ctx.session.context = async () => [
    { type: "assistant", content: [{ type: "tool", state: { status: "error", error: { message: "boom" } } }] },
  ]
  const { getSessionState, loadOutcomes } = await import("../shared.ts")
  const dir = path.join(tmpHome, ".config/opencode/skills/v2-id-skill")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: v2-id-skill\ndescription: short\n---\nbody\n")
  const plugin = createV2Plugin()
  await plugin.setup(ctx)
  const sid = "s-v2-skill-id"
  await toolHooks["execute.after"]({
    tool: "skill", id: "call-skill", sessionID: sid, input: { id: "v2-id-skill" },
    status: "completed", result: { content: "loaded" },
  })
  assert.deepEqual(getSessionState(sid).skills_used, ["v2-id-skill"])
  await sessionHooks["experimental.idle"]({ sessionID: sid, background: [] })
  assert.equal(loadOutcomes().skills["v2-id-skill"]?.fail, 1)
})

test("normalizeTranscript handles V1 parts and V2 content/state shapes", async () => {
  const { normalizeTranscript } = await import("../shared.ts")
  const v1 = normalizeTranscript([{ parts: [{ type: "tool", error: "boom" }, { type: "text", text: "hello" }] }])
  assert.equal(v1.failureSignal?.startsWith("tool_error"), true)
  assert.deepEqual(v1.texts, ["hello"])
  const v2 = normalizeTranscript([{ type: "assistant", content: [{ type: "tool", state: { status: "error", error: { message: "bad" } } }, { type: "text", text: "not that, use X" }] }])
  assert.ok(v2.failureSignal)
  assert.equal(v2.texts.length, 1)
  assert.equal(normalizeTranscript([{ content: [{ type: "text", text: "fine" }] }]).failureSignal, null)
})

test("v2 custom tools return library state and dispose releases registrations", async () => {
  const { ctx, sessionHooks, toolHooks, getTransform } = makeCtx()
  let disposed = 0
  const origHook = ctx.session.hook
  ctx.session.hook = async (name: string, cb: Function) => { sessionHooks[name] = cb; return { dispose: async () => { disposed++ } } }
  const plugin = createV2Plugin()
  const dispose = await plugin.setup(ctx)
  const tools: Record<string, any> = {}
  getTransform()!({ add: (t: any) => { tools[t.name] = t } })
  const cur = JSON.parse((await tools.curator_status.execute({}, { sessionID: "s1" })).content)
  assert.equal(typeof cur.total_learned, "number")
  const evo = JSON.parse((await tools.evolution_status.execute({}, { sessionID: "s1" })).content)
  assert.equal(evo.total_skills, cur.total_learned)
  const opt = JSON.parse((await tools.optimize_skill.execute({ name: "../etc" }, { sessionID: "s1" })).content)
  assert.equal(opt.error, "invalid_skill_name")
  await dispose?.()
  assert.equal(disposed, 4)
})

test("backup retention and stale restore match real timestamp names", async () => {
  const shared = await import("../shared.ts")
  const core = await import("../core.ts")
  const dir = path.join(tmpHome, ".config/opencode/skills/demo2")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "SKILL.md")
  fs.mkdirSync(shared.BACKUP_DIR, { recursive: true })
  for (let i = 0; i < 11; i++) {
    fs.writeFileSync(path.join(shared.BACKUP_DIR, `demo2.2026-12-21T03010${i}651Z.SKILL.md`), `v${i}`)
  }
  fs.writeFileSync(file, "current")
  shared.backupSkill(file)
  const left = fs.readdirSync(shared.BACKUP_DIR).filter((f) => f.startsWith("demo2."))
  assert.equal(left.length, 10)
  assert.ok(left.some((f) => fs.readFileSync(path.join(shared.BACKUP_DIR, f), "utf-8") === "current"), "new backup survives retention")
  const expected = fs.readFileSync(path.join(shared.BACKUP_DIR, left[left.length - 1]), "utf-8")
  fs.writeFileSync(file, "broken")
  const outcome = core.rollbackSkill(file, null, undefined, shared.CANDIDATES_DIR, shared.BACKUP_DIR)
  assert.equal(outcome, "restored-stale")
  assert.equal(fs.readFileSync(file, "utf-8"), expected)
})

test("normalizeTranscript ignores completed tools and catches user correction", async () => {
  const { normalizeTranscript } = await import("../shared.ts")
  const completed = normalizeTranscript([{ content: [{ type: "tool", state: { status: "completed" } }] }])
  assert.equal(completed.failureSignal, null)
  const corrected = normalizeTranscript([{ content: [{ type: "text", text: "not that, use X instead" }] }])
  assert.ok(corrected.failureSignal?.startsWith("user_correction"))
})

test("distill_skill and mark_skill_optimized return usable results", async () => {
  const { ctx, getTransform } = makeCtx()
  const plugin = createV2Plugin()
  await plugin.setup(ctx)
  const tools: Record<string, any> = {}
  getTransform()!({ add: (t: any) => { tools[t.name] = t } })
  const d = JSON.parse((await tools.distill_skill.execute({ context: "demo" }, { sessionID: "s1" })).content)
  assert.ok(d.distilled_skill_directory.includes(".config/opencode/skills"))
  assert.equal(d.user_hint, "demo")
  const marked = JSON.parse((await tools.mark_skill_optimized.execute({ name: "demo" }, { sessionID: "s1" })).content)
  assert.equal(marked.ok, true)
  assert.equal(marked.skill, "demo")
})

test("normalizeTranscript ignores errors the plugin raised itself", async () => {
  const { normalizeTranscript } = await import("../shared.ts")
  const own = "[self-improving-skills] SKILL.md가 규칙에 맞지 않아 쓰지 않았습니다: description too long"
  assert.equal(normalizeTranscript([{ parts: [{ type: "tool", state: { status: "error", error: own } }] }]).failureSignal, null)
  assert.equal(normalizeTranscript([{ type: "assistant", content: [{ type: "tool", state: { status: "error", error: { message: own } } }] }]).failureSignal, null)
  assert.equal(normalizeTranscript([{ parts: [{ type: "tool", error: own }] }]).failureSignal, null)
  // A real tool error after the plugin's own one still counts.
  const mixed = normalizeTranscript([{ parts: [
    { type: "tool", state: { status: "error", error: own } },
    { type: "tool", state: { status: "error", error: "File not found: /x" } },
  ] }])
  assert.equal(mixed.failureSignal, "tool_error: File not found: /x")
})
