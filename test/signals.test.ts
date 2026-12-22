import test, { after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "sis-signals-"))
process.env.HOME = tmpHome
after(() => fs.rmSync(tmpHome, { recursive: true, force: true }))

const { createV2Plugin } = await import("../index-v2.ts")
const shared = await import("../shared.ts")
const { isBenignExit } = await import("../core.ts")

for (const name of ["alpha", "beta"]) {
  const dir = path.join(shared.SKILLS_DIR, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: short\n---\nbody\n`)
}

test("looksLikeCorrection: corrections", () => {
  for (const text of [
    "틀렸어. 다시 해줘", "틀렸어", "잘못됐어", "결과가 잘못 나왔어", "아니야", "아니, 합계를 빼라고", "그게 아니라 표로 줘",
    "그건 아니지", "다시 해줘", "다시 만들어줘", "여전히 안 돼", "아직도 안 돼", "답이 틀린 것 같아",
    "that is wrong", "That's wrong", "No, use a table", "no", "No. That's not it", "wrong", "you got it wrong",
    "this is incorrect", "not that, use X instead", "that's not right", "that's not what I asked", "try again",
    "do it again", "still broken", "it still doesn't work", "still failing", "아니야 표로 줘",
    "다시 해 주십시오", "다시 하세요", "잘못된 것 같아", "이거 아니야", "이건 틀린 답이야",
  ]) assert.equal(shared.looksLikeCorrection(text), true, text)
})

test("looksLikeCorrection: ordinary messages", () => {
  for (const text of [
    "고마워", "틀린 데가 없네", "틀렸는지 확인해줘", "잘못된 부분이 있는지 봐줘", "잘못된 게 없네", "별거 아니야",
    "A가 아니라 B인 경우도 처리하는 함수를 새로 만들어줘", "이 파일도 수정해줘", "README의 오타를 고쳐줘",
    "There is no file", "no problem, thanks", "No worries", "No issues, thanks", "add a no-cache header",
    "what is wrong with this server?", "fix this typo in README", "check whether the answer is wrong",
    "handle incorrect input", "고쳐줘", "수정해줘", "fix this",
    "The options are yes, no, and maybe", "If the request fails, try again up to 3 times",
    "It is wrong to log passwords, so mask them", "비밀번호가 틀렸을 때 오류를 보여줘",
    "로그인이 잘못되었을 때 안내문 추가해줘", "실패하면 다시 해줘", "잘못된 것 같은지 봐줘", "```\nwrong\n```",
  ]) assert.equal(shared.looksLikeCorrection(text), false, text)
})

test("isBenignExit: a probe saying no", () => {
  for (const command of [
    "grep foo a.txt", 'cd src && grep -rn "a && b; c" . 2>&1', "cat x | grep foo", "rg 'a|b' src", "ls; grep x f",
    "npm test || grep x log", "diff a b", "git -C r diff --exit-code", "[ -f x ]", "[[ -f x && -d y ]]",
    "command -v bun", "LC_ALL=C /usr/bin/grep x f", "timeout 5 grep x f", 'for f in *; do grep x "$f"; done',
  ]) assert.equal(isBenignExit(command, 1), true, command)
})

test("isBenignExit: failures", () => {
  for (const [command, exit] of [
    ["grep foo none.txt", 2], ["wc -l none", 1], ["npm test", 1], ["npm test && grep ok log", 1],
    ["grep x f; npm test", 1], ["grep x f | wc -l none", 1], ["set -e; npm test; grep x f", 1], ['echo "grep"; false', 1],
    ["timeout 5 grep x f", 124], ['bash -c "grep x f"', 1], ["", 1], ["ls | xargs grep x", 123],
    ['x="$(npm test)" && grep a b', 1], ["(npm test) && grep a b", 1], ["grep a <<EOF\nx\nEOF", 1],
    ["set -o pipefail; npm test | grep x", 1], ["npm test & grep x f", 1],
  ] as const) assert.equal(isBenignExit(command, exit), false, command)
})

test("isBenignExit: an error of the shell itself is a failure", () => {
  for (const [command, output] of [
    ["cd none && grep x f", "bash: line 1: cd: none: No such file or directory"],
    ["grep x < missing.txt", "/bin/bash: line 1: missing.txt: No such file or directory"],
    ["grep x f > /no/dir/out", "zsh:1: no such file or directory: /no/dir/out"],
  ]) assert.equal(isBenignExit(command, 1, output), false, command)
  assert.equal(isBenignExit("cd src && diff a b", 1, "1c1\n< a\n---\n> b"), true)
})

async function host(step = false) {
  const hooks: Record<string, any> = {}
  const toolHooks: Record<string, any> = {}
  const state: { messages: any[]; fail: boolean } = { messages: [], fail: false }
  const ctx: any = {
    location: { directory: tmpHome },
    session: {
      // A 2.5.1 host silently ignores `experimental.step`.
      hook: async (name: string, cb: any) => {
        if (step || name !== "experimental.step") hooks[name] = cb
        return { dispose: async () => {} }
      },
      context: async () => { if (state.fail) throw new Error("unavailable"); return state.messages },
    },
    tool: {
      hook: async (name: string, cb: any) => { toolHooks[name] = cb; return { dispose: async () => {} } },
      transform: async () => ({ dispose: async () => {} }),
    },
  }
  await createV2Plugin().setup(ctx)
  const use = (sid: string, name: string) => toolHooks["execute.after"]({
    tool: "skill", id: `c-${sid}`, sessionID: sid, input: { id: name }, status: "completed", result: { content: "ok" },
  })
  const idle = () => (sid: string) => hooks["experimental.idle"]({ sessionID: sid })
  return { hooks, state, use, idle: idle() }
}

let id = 0
const user = (text: string) => ({ id: `m${++id}`, type: "user", text })
const assistant = (...content: any[]) => ({ id: `m${++id}`, type: "assistant", content })
const say = (text: string) => ({ type: "text", text })
const call = (name: string) => ({ type: "tool", name: "skill", state: { status: "completed", input: { id: name } } })
const sh = (command: string, exit: number, text = "") => ({
  type: "tool", name: "shell", state: { status: "completed", input: { command }, content: [say(text)], metadata: { exit } },
})
const boom = { type: "tool", name: "read", state: { status: "error", error: { message: "boom" } } }
const outcome = (sid: string, name = "alpha") => shared.loadOutcomes().skills[name]?.sessions[sid]

function fill(sid: string) {
  shared.updateSessionState(sid, { tool_calls: shared.READONLY_THRESHOLD, seg_start: { tool_calls: 0, file_edits: 0 } })
}
const msg = (text: string) => ({ role: "user", content: [say(text)] })

test("context delivers the nudge and keeps it in place until idle", async () => {
  const h = await host()
  const sid = "s-context-nudge"
  fill(sid)
  const run = async (n: number) => {
    const req = { sessionID: sid, system: [], messages: Array.from({ length: n }, (_, i) => msg(`m${i}`)) as any[] }
    await h.hooks.context(req)
    return req.messages
  }
  const first = await run(2)
  assert.equal(first.length, 3)
  assert.match(first[2].content[0].text, /SELF-IMPROVEMENT NUDGE/)
  const later = [msg("m0"), msg("m1"), { role: "assistant", content: [] }, { role: "tool", content: [] }] as any[]
  await h.hooks.context({ sessionID: sid, system: [], messages: later })
  const second = later
  assert.equal(second.length, 5)
  assert.deepEqual(second[2], first[2])
  assert.equal((await run(1)).length, 1, "dropped after compaction")
  fill(sid)
  assert.equal((await run(2)).length, 3)
  await h.idle(sid)
  assert.equal((await run(3)).length, 3)
})

test("a carried nudge ends at new user input and never splits a tool call from its result", async () => {
  const h = await host()
  for (const next of [msg("new input"), { role: "tool", content: [] }]) {
    const sid = `s-carried-${next.role}`
    fill(sid)
    await h.hooks.context({ sessionID: sid, system: [], messages: [msg("a")] })
    const messages: any[] = [msg("a"), next]
    await h.hooks.context({ sessionID: sid, system: [], messages })
    assert.equal(messages.length, 2)
  }
})

test("context does not consume the nudge without messages or a session id", async () => {
  const h = await host()
  const sid = "s-context-none"
  fill(sid)
  await h.hooks.context({ sessionID: sid, system: [] })
  await h.hooks.context({ system: [], messages: [] })
  const req = { sessionID: sid, system: [], messages: [] as any[] }
  await h.hooks.context(req)
  assert.equal(req.messages.length, 1)
})

test("a nudge taken by the step hook is not repeated by context", async () => {
  const h = await host(true)
  const sid = "s-step-first"
  fill(sid)
  const step = { sessionID: sid, messages: [] as any[] }
  await h.hooks["experimental.step"](step)
  assert.equal(step.messages.length, 1)
  const req = { sessionID: sid, system: [], messages: [msg("hi")] as any[] }
  await h.hooks.context(req)
  assert.equal(req.messages.length, 1)
})

for (const reuse of [false, true]) {
  test(`a correction in the next turn fails the skill (${reuse ? "called again" : "not called again"})`, async () => {
    const h = await host()
    const sid = `s-next-turn-${reuse}`
    h.state.messages = [user("do it"), assistant(call("alpha"), say("done"))]
    await h.use(sid, "alpha")
    await h.idle(sid)
    assert.equal(outcome(sid), "ok")
    // A new adapter instance: the pending review comes from the state file.
    const again = await host()
    again.state.messages = [...h.state.messages, user("틀렸어"), assistant(...(reuse ? [call("alpha")] : []), say("fixed"))]
    if (reuse) await again.use(sid, "alpha")
    await again.idle(sid)
    assert.equal(outcome(sid), "fail")
    assert.equal(shared.loadOutcomes().skills.alpha.fail_signals[0], "user_correction: 틀렸어")
  })
}

test("a repeated idle without user input keeps the pending review", async () => {
  const h = await host()
  const sid = "s-repeated-idle"
  h.state.messages = [user("do it"), assistant(call("alpha"))]
  await h.use(sid, "alpha")
  await h.idle(sid)
  await h.idle(sid)
  h.state.messages.push({ id: `m${++id}`, type: "synthetic", text: "background job finished" }, assistant(say("noted")))
  await h.idle(sid)
  assert.equal(outcome(sid), "ok")
  h.state.messages.push(user("틀렸어"), assistant(say("sorry")))
  await h.idle(sid)
  assert.equal(outcome(sid), "fail")
})

test("a correction two turns later is not attributed", async () => {
  const h = await host()
  const sid = "s-third-turn"
  h.state.messages = [user("do it"), assistant(call("alpha"))]
  await h.use(sid, "alpha")
  await h.idle(sid)
  h.state.messages.push(user("thanks"), assistant(say("ok")))
  await h.idle(sid)
  h.state.messages.push(user("틀렸어"), assistant(say("sorry")))
  await h.idle(sid)
  assert.equal(outcome(sid), "ok")
})

async function score(sid: string, messages: any[], names = ["alpha"]) {
  const h = await host()
  h.state.messages = messages
  for (const n of names) await h.use(sid, n)
  await h.idle(sid)
  return outcome(sid)
}

test("only activity after the skill call is scored", async () => {
  assert.equal(await score("s-before", [user("go"), assistant(boom, call("alpha"), say("that is wrong"))]), "ok")
  assert.equal(await score("s-after", [user("go"), assistant(call("alpha"), boom)]), "fail")
  assert.equal(await score("s-synth", [user("go"), assistant(call("alpha")), { id: "x", type: "synthetic", text: "틀렸어" }]), "ok")
})

test("shell exit codes", async () => {
  assert.equal(await score("s-wc", [assistant(call("alpha"), sh("wc -l none", 1))]), "fail")
  assert.equal(shared.loadOutcomes().skills.alpha.fail_signals[0], "shell_exit_1: wc -l none")
  assert.equal(await score("s-grep", [assistant(call("alpha"), sh("grep x f", 1))]), "ok")
  assert.equal(await score("s-cd", [assistant(call("alpha"), sh("cd none && grep x f", 1, "bash: line 1: cd: none: No such file"))]), "fail")
  assert.equal(await score("s-empty", []), "ok")
})

test("a failure early in a long first turn is found", async () => {
  const rest = Array.from({ length: 40 }, () => assistant(say("working")))
  assert.equal(await score("s-long-first", [user("go"), assistant(call("alpha"), sh("npm test", 1)), ...rest]), "fail")
})

test("a correction at the start of a long turn is found", async () => {
  const h = await host()
  const sid = "s-long"
  h.state.messages = [user("do it"), assistant(call("alpha"))]
  await h.use(sid, "alpha")
  await h.idle(sid)
  h.state.messages.push(user("틀렸어"), ...Array.from({ length: 60 }, () => assistant(say("working"))))
  await h.idle(sid)
  assert.equal(outcome(sid), "fail")
})

test("an unreadable transcript defers scoring", async () => {
  const h = await host()
  const sid = "s-defer"
  h.state.messages = [assistant(call("alpha"), boom)]
  await h.use(sid, "alpha")
  h.state.fail = true
  await h.idle(sid)
  assert.equal(outcome(sid), undefined)
  assert.equal(shared.getSessionState(sid).outcome_recorded, false)
  h.state.fail = false
  await h.idle(sid)
  assert.equal(outcome(sid), "fail")
})

test("skills scored in an old state are not scored again", async () => {
  const h = await host()
  const sid = "s-old-state"
  shared.updateSessionState(sid, { skills_used: ["beta"], outcome_recorded: true })
  await h.use(sid, "alpha")
  assert.deepEqual(shared.getSessionState(sid).skills_used, ["alpha"])
})

test("V1 shapes: next-turn correction and shell exit", async () => {
  const messages: any[] = []
  const loop = shared.createLoop({ baseDir: tmpHome, readMessages: async () => messages })
  const v1 = (role: string, ...parts: any[]) => ({ info: { id: `v${++id}`, role }, parts })
  const skill = { type: "tool", tool: "skill", state: { status: "completed", input: { name: "alpha" } } }
  const bash = (command: string) => ({ type: "tool", tool: "bash", state: { status: "completed", input: { command }, metadata: { exit: 1 } } })

  const sid = "s-v1-correction"
  messages.push(v1("user", say("go")), v1("assistant", skill, bash("grep x f")))
  await loop.after("skill", { name: "alpha" }, "c1", sid)
  await loop.idle(sid)
  assert.equal(outcome(sid), "ok")
  messages.push(v1("user", { type: "text", text: "틀렸어", synthetic: true }), v1("assistant", say("that is wrong")))
  await loop.after("skill", { name: "alpha" }, "c2", sid)
  await loop.idle(sid)
  assert.equal(outcome(sid), "ok", "synthetic and assistant text are not corrections")
  messages.push(v1("user", say("아니야")))
  await loop.idle(sid)
  assert.equal(outcome(sid), "fail")

  messages.length = 0
  messages.push(v1("assistant", skill, bash("npm test")))
  await loop.after("skill", { name: "alpha" }, "c3", "s-v1-shell")
  await loop.idle("s-v1-shell")
  assert.equal(outcome("s-v1-shell"), "fail")
})

const run = (command: string, exit: number, workdir?: string) => ({
  type: "tool", name: "shell", state: { status: "completed", input: { command, workdir }, metadata: { exit } },
})

test("only the last result of a command counts within a turn", async () => {
  const turn = (sid: string, ...parts: any[]) => score(sid, [user("go"), assistant(call("alpha"), ...parts)])
  assert.equal(await turn("r-pass", run("npm test", 1), run(" npm test ", 0)), "ok")
  assert.equal(await turn("r-fail", run("npm test", 0), run("npm test", 1)), "fail")
  assert.equal(await turn("r-again", run("npm test", 1), run("npm test", 0), run("npm test", 1)), "fail")
  assert.equal(await turn("r-other", run("npm test", 1), run("npm run lint", 0)), "fail")
  assert.equal(await turn("r-dir", run("npm test", 1, "a"), run("npm test", 0, "b")), "fail")
  assert.equal(await turn("r-benign", run("grep x f", 2), run("grep x f", 1)), "fail")
  assert.equal(await turn("r-two", run("a", 1), run("b", 1), run("a", 0)), "fail")
  assert.equal(await turn("r-both", run("a", 1), run("b", 1), run("a", 0), run("b", 0)), "ok")
  assert.equal(await turn("r-tool", boom, run("npm test", 1), run("npm test", 0)), "fail")
})

/** Scores a first turn, then returns a function that appends and scores another. */
async function session(sid: string, ...parts: any[]) {
  const messages: any[] = []
  const next = async (text: string, ...more: any[]) => {
    const h = await host() // a new instance: everything carried over is on disk
    messages.push(user(text), assistant(...more))
    h.state.messages = messages
    if (messages.length === 2) await h.use(sid, "alpha")
    await h.idle(sid)
    return outcome(sid)
  }
  await next("go", call("alpha"), ...parts)
  return next
}
const alpha = () => shared.loadOutcomes().skills.alpha
const count = (signal: string) => alpha().fail_signals.filter((s) => s === signal).length

test("a later turn that passes the command takes the failure back", async () => {
  const before = { ok: alpha().ok, fail: alpha().fail }
  const next = await session("t-recover", run("make all", 2))
  assert.equal(outcome("t-recover"), "fail")
  assert.equal(await next("continue", run("make all", 0)), "ok")
  assert.deepEqual({ ok: alpha().ok, fail: alpha().fail }, { ok: before.ok + 1, fail: before.fail })
  assert.equal(count("shell_exit_2: make all"), 0)
  assert.equal(shared.getSessionState("t-recover").open_shell_failures, null)
})

test("every failed command has to pass, across turns", async () => {
  const next = await session("t-two", run("c1", 1), run("c2", 1))
  assert.equal(await next("continue", run("c1", 0)), "fail")
  assert.equal(await next("continue", run("c1", 0)), "fail")
  assert.equal(await next("continue", run("c2", 0)), "ok")
})

test("another session's identical signal is kept", async () => {
  await session("t-keep", run("make keep", 1))
  const next = await session("t-gone", run("make keep", 1))
  assert.equal(await next("continue", run("make keep", 0)), "ok")
  assert.equal(count("shell_exit_1: make keep"), 1)
  assert.equal(outcome("t-keep"), "fail")
})

test("a corrected or tool-error failure is not taken back", async () => {
  const corrected = await session("t-corrected", run("npm test", 1))
  assert.equal(await corrected("틀렸어"), "fail")
  assert.equal(await corrected("continue", run("npm test", 0)), "fail")
  const errored = await session("t-errored", boom, run("npm test", 1))
  assert.equal(await errored("continue", run("npm test", 0)), "fail")
})

test("V1 shapes: a shell failure is taken back in a later turn", async () => {
  const messages: any[] = []
  const loop = shared.createLoop({ baseDir: tmpHome, readMessages: async () => messages })
  const bash = (exit: number) => ({ type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, metadata: { exit } } })
  const v1 = (role: string, ...parts: any[]) => ({ info: { id: `w${++id}`, role }, parts })
  const sid = "s-v1-recover"
  messages.push(v1("user", say("go")), v1("assistant", { type: "tool", tool: "skill", state: { status: "completed", input: { name: "alpha" } } }, bash(1)))
  await loop.after("skill", { name: "alpha" }, "c1", sid)
  await loop.idle(sid)
  assert.equal(outcome(sid), "fail")
  messages.push(v1("user", say("continue")), v1("assistant", bash(0)))
  await loop.idle(sid)
  assert.equal(outcome(sid), "ok")
})

const report = async (messages: any[], sid: string, args: any, fail = false) => {
  const loop = shared.createLoop({
    baseDir: tmpHome,
    readMessages: async () => { if (fail) throw new Error("unavailable"); return messages },
  })
  return JSON.parse(await loop.reportCorrection({ about: "previous_result", ...args }, sid))
}
const ADVISORY = /\[정정 확인 · correction check\] Your previous turn used the skill 'alpha'/

/** A scored first turn with `alpha`, then a second user message. */
async function reviewed(sid: string, text: string, ...first: any[]) {
  const h = await host()
  h.state.messages = [user("make a table"), assistant(call("alpha"), say("assistant words"), ...first)]
  await h.use(sid, "alpha")
  await h.idle(sid)
  h.state.messages.push(user(text))
  const advisory = async () => {
    const req = { sessionID: sid, system: [] as any[] }
    await h.hooks.context(req)
    return String(req.system[0].text)
  }
  return { ...h, advisory }
}

test("a reported correction with the user's words fails the skill once", async () => {
  const sid = "c-ok"
  const h = await reviewed(sid, "합계  행이 빠졌잖아.\n넣어 줘")
  assert.match(await h.advisory(), ADVISORY)
  const result = await report(h.state.messages, sid, { quote: "“합계 행이 빠졌잖아. 넣어 줘”" })
  assert.deepEqual(result, { recorded: true, skills: ["alpha"] })
  const signal = "user_correction: 합계 행이 빠졌잖아. 넣어 줘"
  assert.equal(outcome(sid), "fail")
  assert.equal(count(signal), 1)
  assert.deepEqual(shared.getSessionState(sid).pending_review, [])
  assert.doesNotMatch(await h.advisory(), ADVISORY)
  h.state.messages.push(assistant(say("fixed")))
  await h.idle(sid)
  assert.equal(count(signal), 1)
})

test("a correction is refused unless the quote is in the current user message", async () => {
  const sid = "c-refused"
  const h = await reviewed(sid, "합계가 빠졌어")
  h.state.messages.push(assistant(say("only the assistant said this")), { id: "syn", type: "synthetic", text: "synthetic words" })
  for (const quote of ["made up words", "only the assistant said this", "synthetic words", "make a table", "합", ""]) {
    assert.equal((await report(h.state.messages, sid, { quote })).recorded, false, quote)
  }
  const unknown = await report(h.state.messages, sid, { quote: "합계가", skill: "beta" })
  assert.deepEqual(unknown.candidates, ["alpha"])
  assert.equal((await report(h.state.messages, sid, { quote: "합계가" }, true)).recorded, false)
  assert.equal((await report(h.state.messages, "c-nobody", { quote: "합계가" })).recorded, false)
  assert.equal(outcome(sid), "ok")
  assert.deepEqual(shared.getSessionState(sid).pending_review, ["alpha"])
})

test("the target of a correction must be named", async () => {
  const sid = "c-about"
  const h = await reviewed(sid, "the last row is missing")
  for (const about of [undefined, "", "both"]) {
    const refused = await report(h.state.messages, sid, { about, quote: "the last row is missing" })
    assert.match(refused.reason, /`about` must be/)
  }
  assert.deepEqual(shared.getSessionState(sid).pending_review, ["alpha"])
  assert.equal(outcome(sid), "ok")
})

test("trouble in something else is not recorded, even if the words look like a correction", async () => {
  const text = "협력사 시스템 결과가 틀렸어요. 문의 메일 써 줘"
  const finish = async (sid: string, answered: boolean) => {
    const h = await reviewed(sid, text)
    if (answered) {
      const other = await report(h.state.messages, sid, { about: "something_else", quote: "협력사 시스템 결과가 틀렸어요" })
      assert.equal(other.recorded, false)
      assert.doesNotMatch(await h.advisory(), ADVISORY)
    }
    h.state.messages.push(assistant(say("draft")))
    await h.idle(sid)
    return outcome(sid)
  }
  assert.equal(await finish("c-other", true), "ok")
  // Without the model's answer the text patterns still decide.
  assert.equal(await finish("c-silent", false), "fail")
})

test("a correction is reported in the first step of the turn, not after a look around", async () => {
  const sid = "c-late"
  const h = await reviewed(sid, "the batch prints None")
  const loop = shared.createLoop({ baseDir: tmpHome, readMessages: async () => h.state.messages })
  const tryReport = async () =>
    JSON.parse(await loop.reportCorrection({ about: "previous_result", quote: "the batch prints None" }, sid))
  assert.match(loop.advisory(sid), ADVISORY)
  await loop.after("read", {}, "1", sid)
  loop.advisory(sid) // the next model call
  assert.match((await tryReport()).reason, /Too late/)
  assert.equal(outcome(sid), "ok")
  // New input starts over; a call made alongside the report does not close it.
  loop.forgetHints(sid)
  loop.advisory(sid)
  await loop.after("read", {}, "2", sid)
  assert.equal((await tryReport()).recorded, true)
})

test("the correction check is gone two turns later", async () => {
  const sid = "c-later"
  const h = await reviewed(sid, "thanks")
  h.state.messages.push(assistant(say("welcome")))
  await h.idle(sid)
  assert.doesNotMatch(await h.advisory(), ADVISORY)
  assert.equal((await report(h.state.messages, sid, { quote: "thanks" })).recorded, false)
})

test("a reported failure is not taken back by a passing command", async () => {
  const sid = "c-shell"
  const h = await reviewed(sid, "표 형식이 달라", sh("npm test", 1))
  assert.equal((await report(h.state.messages, sid, { quote: "형식이 달라" })).recorded, true)
  h.state.messages.push(assistant(sh("npm test", 0)))
  await h.idle(sid)
  assert.equal(outcome(sid), "fail")
})

test("V1 shapes: a reported correction skips synthetic parts", async () => {
  const sid = "c-v1"
  shared.updateSessionState(sid, { pending_review: ["alpha"], scored_upto: "gone" })
  const messages = [{ info: { id: "w1x", role: "user" }, parts: [say("열 순서가 반대야"), { type: "text", text: "hidden", synthetic: true }] }]
  assert.equal((await report(messages, sid, { quote: "hidden" })).recorded, false)
  assert.equal((await report(messages, sid, { quote: "순서가 반대야" })).recorded, true)
  assert.equal(outcome(sid), "fail")
})

test("the report call does not count towards the nudge", async () => {
  const sid = "c-count"
  const loop = shared.createLoop({ baseDir: tmpHome, readMessages: async () => [] })
  await loop.after("read", {}, "a", sid)
  await loop.after("report_skill_correction", { quote: "x" }, "b", sid)
  assert.equal(shared.getSessionState(sid).tool_calls, 1)
})

test("one-off hints stay in the advisory until the turn goes idle", async () => {
  const loop = shared.createLoop({ baseDir: tmpHome, readMessages: async () => [] })
  shared.bumpUsage("beta", "use")
  shared.bumpUsage("beta", "use")
  shared.recordOutcome("beta", "earlier", "fail", "x")
  // Only `beta` is a candidate here.
  const data = shared.loadOutcomes()
  data.skills = { beta: data.skills.beta }
  shared.saveOutcomes(data)
  const sid = "d-hints"
  fs.writeFileSync(path.join(tmpHome, "DEVLOG.md"), "log")
  shared.updateSessionState(sid, { file_edits: 3, last_file_edit_ts: new Date(Date.now() + 60_000).toISOString() })
  const cwd = process.cwd()
  process.chdir(tmpHome)
  try {
    for (let i = 0; i < 2; i++) {
      const text = loop.advisory(sid)
      assert.match(text, /\[진화 후보\] 'beta'/)
      assert.match(text, /\[DEVLOG 알림\]/)
    }
    assert.doesNotMatch(loop.advisory("d-other"), /진화 후보|DEVLOG 알림/)
    await loop.idle(sid)
    assert.doesNotMatch(loop.advisory(sid), /진화 후보|DEVLOG 알림/)
  } finally {
    process.chdir(cwd)
  }
})

test("a report that lands while idle is reading messages is kept, once", async () => {
  const sid = "race-report"
  const h = await reviewed(sid, "틀렸어요 값이 빠졌네요", sh("make", 2))
  h.state.messages.push(assistant(sh("make", 0)))
  let release = () => {}
  const gate = new Promise<void>((r) => { release = r })
  const slow = shared.createLoop({ baseDir: tmpHome, readMessages: async () => { await gate; return h.state.messages } })
  const idles = [slow.idle(sid), slow.idle(sid)]
  assert.equal((await report(h.state.messages, sid, { quote: "값이 빠졌네요" })).recorded, true)
  release()
  await Promise.all(idles)
  assert.equal(outcome(sid), "fail")
  assert.equal(shared.loadOutcomes().skills.alpha.fail_signals.filter((s) => s.includes("값이 빠졌네요")).length, 1)
})

test("overlapping idles record a shell failure once", async () => {
  const sid = "race-idle"
  const h = await host()
  h.state.messages = [user("go"), assistant(call("alpha"), run("make twice", 2))]
  await h.use(sid, "alpha")
  await Promise.all([h.idle(sid), h.idle(sid)])
  assert.equal(count("shell_exit_2: make twice"), 1)
})

test("new input ends the hints of an interrupted turn", async () => {
  const h = await host()
  const sid = "hint-interrupted"
  const data = shared.loadOutcomes()
  data._meta.evolution_nudge_at = {}
  data.skills.beta = { ok: 0, fail: 1, last_outcome_at: null, fail_signals: [], sessions: {} }
  shared.saveOutcomes(data)
  const advisory = async () => {
    const req = { sessionID: sid, system: [] as any[] }
    await h.hooks.context(req)
    return String(req.system[0].text)
  }
  shared.updateSessionState("other", {})
  const first = await advisory()
  assert.match(first, /진화 후보/)
  assert.match(await advisory(), /진화 후보/)
  for (const name of Object.keys(data.skills)) data._meta.evolution_nudge_at[name] = new Date().toISOString()
  shared.saveOutcomes(data)
  await h.hooks.prompt({ sessionID: sid })
  assert.doesNotMatch(await advisory(), /진화 후보/)
})

test("the DEVLOG hint goes away once DEVLOG.md is updated", async () => {
  const loop = shared.createLoop({ baseDir: tmpHome, readMessages: async () => [] })
  const sid = "d-devlog"
  const file = path.join(tmpHome, "DEVLOG.md")
  fs.writeFileSync(file, "log")
  fs.utimesSync(file, new Date(0), new Date(0))
  shared.updateSessionState(sid, { file_edits: 3, last_file_edit_ts: new Date().toISOString() })
  const cwd = process.cwd()
  process.chdir(tmpHome)
  try {
    assert.match(loop.advisory(sid), /DEVLOG 알림/)
    assert.match(loop.advisory(sid), /DEVLOG 알림/)
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000))
    assert.doesNotMatch(loop.advisory(sid), /DEVLOG 알림/)
  } finally {
    process.chdir(cwd)
  }
})
