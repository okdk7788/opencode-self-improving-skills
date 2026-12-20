import test from "node:test"
import assert from "node:assert/strict"
import { createV2Plugin } from "../index-v2.ts"

test("v2 adapter registers step, tool and idle hooks plus custom tools", async () => {
  const sessionHooks: Record<string, Function> = {}
  const toolHooks: Record<string, Function> = {}
  let transform: Function | null = null
  const ctx = {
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
  const plugin = createV2Plugin()
  const dispose = await plugin.setup(ctx as any)
  assert.equal(typeof dispose, "function")
  assert.ok(sessionHooks["experimental.step"])
  assert.ok(sessionHooks["experimental.idle"])
  assert.ok(toolHooks["execute.before"])
  assert.ok(toolHooks["execute.after"])
  assert.ok(transform)

  const added: string[] = []
  transform!({ add: (t: any) => added.push(t.name) })
  assert.deepEqual(added.sort(), ["curator_status", "distill_skill", "evolution_status", "mark_skill_optimized", "optimize_skill"])

  const step = { sessionID: "s1", first: true, messages: [] as any[] }
  await sessionHooks["experimental.step"](step)
  assert.ok(step.messages.some((m) => m.description === "self-improving-skills advisory"))
  await dispose()
})
