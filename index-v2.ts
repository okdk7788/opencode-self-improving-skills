/**
 * self-improving-skills — OpenCode V2 adapter.
 *
 * The loop itself lives in shared.ts (SDK-independent). This file only maps
 * V2 hooks (`session.hook`, `tool.hook`, `tool.transform`) onto that loop.
 *
 * Differences from V1 that matter:
 * - Advisory goes into `context.system` (not persisted history).
 * - Nudges go into `experimental.step` messages; hosts without that hook get
 *   them from the `context` hook instead.
 * - `execute.after` cannot reject a tool call in V2, so validation failures
 *   replace misleading success text with the recovery outcome instead of
 *   throwing.
 */

import { Plugin } from "@opencode/plugin"
import { SisBlockError } from "./core.ts"
import { ensureDirs, createLoop } from "./shared.ts"

export function createV2Plugin() {
  return Plugin.define({
    id: "self-improving-skills",
    async setup(ctx: Plugin.Context) {
      ensureDirs()
      const loop = createLoop({
        baseDir: ctx.location?.directory ?? process.cwd(),
        readMessages: async (sid) => {
          const msgs: any = await ctx.session.context({ sessionID: sid })
          if (Array.isArray(msgs)) return msgs
          if (Array.isArray(msgs?.data)) return msgs.data
          return []
        },
        log: (level, message) => {
          try { console[level === "error" ? "error" : "log"](`[self-improving-skills] ${message}`) } catch { /* noop */ }
        },
      })

      const registrations: Array<{ dispose: () => Promise<void> }> = []
      const track = async (p: Promise<{ dispose: () => Promise<void> }>) => { registrations.push(await p) }

      // Nudges delivered through `context` are not stored in history, so they
      // are re-inserted at the same position until the turn goes idle.
      const carried = new Map<string, { index: number; text: string }>()

      // Advisory: system part, not history.
      await track(ctx.session.hook("context", (req) => {
        try {
          req.system.push({ type: "text", text: loop.advisory(req.sessionID ?? null) })
        } catch { /* advisory is best-effort */ }
        try {
          const sid: string | undefined = req.sessionID
          const messages: any = req.messages
          if (!sid || !Array.isArray(messages)) return
          const nudge = loop.takeNudge(sid)
          if (nudge) carried.set(sid, { index: messages.length, text: nudge.text })
          const kept = carried.get(sid)
          if (!kept) return
          // Compacted, or new user input after an interrupted turn (no idle
          // there): the nudge is over. Never split a call from its result.
          const later = messages.slice(kept.index)
          if (messages.length < kept.index || later[0]?.role === "tool" || later.some((m: any) => m?.role === "user")) {
            carried.delete(sid)
            return
          }
          messages.splice(kept.index, 0, { role: "user", content: [{ type: "text", text: kept.text }] })
        } catch { /* best-effort */ }
      }))

      // An interrupted turn has no idle, so new input also ends its hints.
      await track(ctx.session.hook("prompt", (input) => {
        try { loop.forgetHints(input.sessionID) } catch { /* best-effort */ }
      }))

      // High-visibility nudge: synthetic message before the step.
      await track(ctx.session.hook("experimental.step", (step) => {
        try {
          const nudge = loop.takeNudge(step.sessionID ?? null)
          if (nudge) {
            step.messages.push({ text: nudge.text, description: "self-improving-skills nudge" })
          }
        } catch { /* best-effort */ }
      }))

      await track(ctx.tool.hook("execute.before", (input) => {
        try {
          loop.before(input.tool, input.input, input.id, input.sessionID ?? "_unknown_session")
        } catch (e) {
          if (e instanceof SisBlockError) throw e
        }
      }))

      await track(ctx.tool.hook("execute.after", async (input) => {
        try {
          const sid: string = input.sessionID ?? "_unknown_session"
          const err = await loop.after(input.tool, input.input, input.id, sid, { failed: input.status !== "completed" })
          if (!err) return
          if (input.status !== "completed") {
            const cause: unknown = input.error
            const original = typeof cause === "string" ? cause : input.error?.message
            const message = [original, err].filter(Boolean).join("\n")
            if (cause && typeof cause === "object" && Reflect.set(cause, "message", message)) return
            // A frozen Error has non-enumerable diagnostics. Copy its descriptors
            // rather than losing stack, name or cause through a spread.
            const replacement = cause && typeof cause === "object"
              ? Object.create(Object.getPrototypeOf(cause), {
                  ...Object.getOwnPropertyDescriptors(cause),
                  ...(cause instanceof Error ? { stack: { value: cause.stack } } : {}),
                  message: { value: message, enumerable: true },
                })
              : { message }
            if (!Reflect.set(input, "error", replacement)) console.error(err)
          } else {
            // The model sees content, while programmatic callers can see output.
            // Replace the success message in both channels, not just one.
            const { output, content, ...rest } = input.result ?? {}
            const attachments = Array.isArray(content) ? content.filter(part => part.type !== "text") : []
            if (!Reflect.set(input, "result", {
              ...rest,
              ...(typeof output === "string" ? { output: err } : {}),
              content: [{ type: "text", text: err }, ...attachments],
            })) console.error(err)
          }
        } catch { console.error("[self-improving-skills] Could not report the tool outcome; inspect any edited skills.") }
      }))

      await track(ctx.session.hook("experimental.idle", async (idle) => {
        const sessionId: string | undefined = idle.sessionID
        if (!sessionId) return
        carried.delete(sessionId)
        await loop.idle(sessionId)
      }))

      // Direct tools, as on V1: the advisory and nudges name them, and V2
      // otherwise offers plugin tools only inside Code Mode (`execute`).
      const direct = { codemode: false } as const
      await track(ctx.tool.transform((editor) => {
        editor.add({
          options: direct,
          name: "report_skill_correction",
          description:
            "Record that the user's current message corrects the result of a skill used in the previous turn. " +
            "Call it once, before other work, when the user would not have sent the message had that result been right: they say so, or only state a symptom, a contradicting fact, or something missing, extra or in the wrong form. " +
            "Do not call it for a next task, an addition, a plain question, approval, or trouble in something the previous turn neither made nor changed.",
          input: {
            type: "object",
            properties: {
              about: {
                type: "string",
                enum: ["previous_result", "something_else"],
                description: "What the user says is off. `previous_result`: what the previous turn delivered (its answer, the files it made or changed). `something_else`: trouble that was there before that turn, or in anything the user names apart from it (a job, service, vendor, colleague's or older code, another tool), even with the same symptom or a likely link.",
              },
              quote: { type: "string", description: "The user's words, copied exactly from their current message." },
              skill: { type: "string", description: "Optional: only this skill. Default: every skill awaiting review." },
            },
            required: ["about", "quote"],
          },
          async execute(args, toolCtx) {
            return { content: await loop.reportCorrection(args, toolCtx?.sessionID) }
          },
        })

        editor.add({
          options: direct,
          name: "distill_skill",
          description:
            "Trigger the self-improvement loop: distill reusable techniques from the current session into a learned skill. " +
            "Returns the decision procedure (patch vs create, anti-patterns, SKILL.md format). " +
            "Call this after complex work, debugging wins, or new technique discoveries — OR when the system advisory tells you the work warrants distillation. " +
            "Never use for one-off tasks (specific PR, specific bug, environment-specific workaround).",
          input: {
            type: "object",
            properties: { context: { type: "string", description: "Optional: free-text hint about what technique to focus on, or which existing skill to update." } },
          },
          async execute(args, toolCtx) {
            return { content: await loop.distillSkill(args, toolCtx?.sessionID) }
          },
        })

        editor.add({
          options: direct,
          name: "curator_status",
          description:
            "Show the state of the learned-skill library: usage counts, idle days, and stale/archive candidates " +
            "(30/45 days idle; 60/90 if used 3+ times; user-authored, pinned and bundled skills excluded). " +
            "Archiving is done by moving the skill folder to the archive folder after the user confirms.",
          input: { type: "object", properties: {} },
          async execute() {
            return { content: loop.curatorStatus() }
          },
        })

        editor.add({
          options: direct,
          name: "optimize_skill",
          description:
            "GEPA-style skill evolution: gather failure traces for a skill → generate candidate rewrites → judge against rubric → pick Pareto-best → return diff for human approval. " +
            "Call when `evolution_status` shows a skill with high use but high failure rate. " +
            "Returns the procedure; the agent executes the actual rewrite as Edit (which passes through the backup/validate hooks).",
          input: {
            type: "object",
            properties: { name: { type: "string", description: "Skill name to optimize. If empty, the agent should call `evolution_status` first to pick the top candidate." } },
          },
          async execute(args) {
            return { content: loop.optimizeSkill(args) }
          },
        })

        editor.add({
          options: direct,
          name: "evolution_status",
          description:
            "Show outcome stats (success/failure counts) and optimization-candidate ranking for learned skills. " +
            "Use this before optimize_skill to pick the right target, or to monitor skill health.",
          input: { type: "object", properties: {} },
          async execute() {
            return { content: loop.evolutionStatus() }
          },
        })

        editor.add({
          options: direct,
          name: "mark_skill_optimized",
          description:
            "INTERNAL — call this after applying an optimized rewrite to a skill, so the plugin records the optimization timestamp. " +
            "Do not call directly; the optimize_skill procedure instructs when to use it.",
          input: { type: "object", properties: { name: { type: "string", description: "Skill name that was just optimized." } } },
          async execute(args) {
            return { content: loop.markSkillOptimized(args) }
          },
        })
      }))

      return async () => {
        loop.clearPending()
        for (const r of registrations.reverse()) {
          try { await r.dispose() } catch { /* best-effort */ }
        }
      }
    },
  })
}

export default createV2Plugin()
