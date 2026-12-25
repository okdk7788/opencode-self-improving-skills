/**
 * self-improving-skills — OpenCode V1 entrypoint.
 *
 * The loop itself lives in shared.ts (SDK-independent). This file only maps
 * V1 hooks (`experimental.chat.*.transform`, `tool.execute.*`, `event`) onto
 * that loop. See index-v2.ts for the OpenCode V2 adapter.
 */

import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import {
  SisBlockError,
} from "./core.ts"
import { ensureDirs, createLoop } from "./shared.ts"

function resolveSessionId(inp: any): string {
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

function resolveEventSessionId(event: any): string | null {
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

export const SelfImprovingSkills: Plugin = async ({ client, directory }) => {
  ensureDirs()
  const loop = createLoop({
    baseDir: directory || process.cwd(),
    readMessages: async (sid) => {
      const resp: any = await (client as any).session.messages({ path: { id: sid }, query: { limit: 200 } })
      return (resp?.data ?? resp ?? []) as any[]
    },
    log: (level, message) => {
      try {
        void client.app.log({ body: { service: "self-improving-skills", level, message } })
      } catch { /* logging best-effort */ }
    },
  })

  return {
    dispose: async () => loop.clearPending(),
    // ── Inject advisory context into every chat turn ──────────────────────
    "experimental.chat.system.transform": async (input, output) => {
      try {
        output.system.push(loop.advisory(resolveSessionId(input)))
      } catch { /* advisory is best-effort */ }
    },

    // ── High-visibility nudge: synthetic LAST user message ────────────────
    "experimental.chat.messages.transform": async (_input, output) => {
      try {
        if (output.messages.length === 0) return
        const nudge = loop.takeNudge(null)
        if (!nudge) return
        const last = output.messages[output.messages.length - 1]
        const sid = nudge.sid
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
              text: nudge.text,
              synthetic: true,
            },
          ],
        })
      } catch { /* best-effort */ }
    },

    // ── Pre-check + backup before SKILL.md edits ──────────────────────────
    "tool.execute.before": async (input, output) => {
      try {
        // In the before-hook the SDK passes args via OUTPUT (mutable), not
        // input — reading input.args silently yields undefined and skips the
        // backup entirely (2026-08-17 data-loss root cause).
        const args = output?.args ?? (input as any).args
        loop.before(input.tool, args, input.callID, resolveSessionId(input))
      } catch (e) {
        if (e instanceof SisBlockError) throw e
      }
    },

    // ── Validate after SKILL.md edits + count all tool calls ──────────────
    "tool.execute.after": async (input, _output) => {
      try {
        const sid = resolveSessionId(input)
        // V1 has no mandatory status field. Honor an explicit failure if supplied.
        const status = (input as { status?: string }).status
        const err = await loop.after(input.tool, input.args, input.callID, sid, {
          failed: status === "error" || status === "failed",
        })
        if (err) throw new SisBlockError(err)
      } catch (e) {
        if (e instanceof SisBlockError) throw e
      }
    },

    // ── Session idle: record outcomes for skills used this session ────────
    event: async ({ event }) => {
      const sessionId = resolveEventSessionId(event)
      const eventType = event.type as string
      if (eventType !== "session.idle" && eventType !== "session.end") return
      if (!sessionId) return
      loop.endSession(sessionId)
      if (eventType === "session.end") return
      await loop.idle(sessionId)
    },

    // ── Custom tools ───────────────────────────────────────────────────────
    tool: {
      report_skill_correction: tool({
        description:
          "Record that the user's current message corrects the result of a skill used in the previous turn. " +
          "Call it once, before other work, when the user would not have sent the message had that result been right: they say so, or only state a symptom, a contradicting fact, or something missing, extra or in the wrong form. " +
          "Do not call it for a next task, an addition, a plain question, approval, or trouble in something the previous turn neither made nor changed.",
        args: {
          about: tool.schema.enum(["previous_result", "something_else"]).describe("What the user says is off. `previous_result`: what the previous turn delivered (its answer, the files it made or changed). `something_else`: trouble that was there before that turn, or in anything the user names apart from it (a job, service, vendor, colleague's or older code, another tool), even with the same symptom or a likely link."),
          quote: tool.schema.string().describe("The user's words, copied exactly from their current message."),
          skill: tool.schema.string().optional().describe("Optional: only this skill. Default: every skill awaiting review."),
        },
        async execute(args, context) {
          return { output: await loop.reportCorrection(args, context.sessionID) }
        },
      }),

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
          return { output: await loop.distillSkill(args, context.sessionID) }
        },
      }),

      curator_status: tool({
        description:
          "Show the state of the learned-skill library: usage counts, idle days, and stale/archive candidates " +
          "(30/45 days idle; 60/90 if used 3+ times; user-authored, pinned and bundled skills excluded). " +
          "Archiving is done by moving the skill folder to the archive folder after the user confirms.",
        args: {},
        async execute() {
          return { output: loop.curatorStatus() }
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
          return { output: loop.optimizeSkill(args) }
        },
      }),

      evolution_status: tool({
        description:
          "Show outcome stats (success/failure counts) and optimization-candidate ranking for learned skills. " +
          "Use this before optimize_skill to pick the right target, or to monitor skill health.",
        args: {},
        async execute() {
          return { output: loop.evolutionStatus() }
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
          return { output: loop.markSkillOptimized(args) }
        },
      }),
    },
  }
}

export default SelfImprovingSkills
