/**
 * OpenCode V2 adapter for the self-improving-skills loop.
 *
 * The V1 entrypoint (index.ts) wires the same loop through
 * `experimental.chat.*.transform`, `tool.execute.*` and the event bus.
 * OpenCode V2 replaced those with `setup(ctx)` and domain hooks, so this file
 * maps the loop onto:
 *
 *   - `session.hook("experimental.step")`  → advisory + nudge messages
 *   - `tool.hook("execute.before" / "execute.after")` → backup, validate, telemetry
 *   - `session.hook("experimental.idle")`  → outcome recording
 *   - `tool.transform`                     → custom tools
 *
 * All storage, validation, similarity and evolution logic is shared with V1.
 */

import { Plugin } from "@opencode/plugin"
import * as path from "path"
import * as fs from "fs"
import {
  BUNDLED_SKILLS,
  SisBlockError,
  isSkillPath,
  skillNameFromPath,
  parsePatchTargets,
  validateSkillText,
  hasProvenanceMarker,
  rollbackSkill,
  resetSegment,
  idleDays,
  curatorCandidates,
  pickNudgeTarget,
  buildNudgeText,
  DESC_CAP_NEW,
  BODY_CAP_NEW,
  type UsageRecord,
} from "./core.ts"
import { learnedCount, relevantToText } from "./similarity.ts"
import {
  SKILLS_DIR,
  STATE_DIR,
  ARCHIVE_DIR,
  BACKUP_DIR,
  CANDIDATES_DIR,
  DEBUG,
  EDIT_TOOLS,
  MAX_LEARNED,
  NUDGE_CFG,
  CURATE_MIN_SKILLS,
  CURATE_INTERVAL_DAYS,
  DISTILL_PROCEDURE,
  GEPA_PROCEDURE,
  ensureDirs,
  nowIso,
  learnedSkillNames,
  seedCreatedBy,
  emptyUsageRecord,
  loadUsage,
  bumpUsage,
  forgetMissingUsage,
  loadOutcomes,
  recordOutcome,
  markOptimized,
  pickEvolutionCandidate,
  loadNudge,
  getSessionState,
  updateSessionState,
  backupSkill,
  readText,
  inventory,
  precheckContent,
  looksLikeCorrection,
  loadCurator,
  saveCurator,
  countLearnedSkills,
} from "./index.ts"

type Pending = { path: string; op: string; existed: boolean | undefined; backup: string | null }

export function createV2Plugin() {
  return Plugin.define({
    id: "self-improving-skills",
    async setup(ctx: any) {
      ensureDirs()
      const baseDir: string = ctx.location?.directory ?? process.cwd()

      const counters: Record<string, { tool_calls: number; file_edits: number }> = {}
      const pendingThisCall: Record<string, Pending[]> = {}

      function debugLog(entry: Record<string, unknown>): void {
        if (!DEBUG) return
        try {
          const dir = path.join(STATE_DIR, "logs")
          fs.mkdirSync(dir, { recursive: true })
          fs.appendFileSync(path.join(dir, "plugin-debug.log"), JSON.stringify({ ts: nowIso(), ...entry }) + "\n")
        } catch { /* best-effort */ }
      }

      function bumpCounters(sessionId: string, tool: string): void {
        if (!counters[sessionId]) {
          const persisted = getSessionState(sessionId)
          counters[sessionId] = { tool_calls: persisted.tool_calls, file_edits: persisted.file_edits }
        }
        counters[sessionId].tool_calls++
        if (EDIT_TOOLS.has(tool)) counters[sessionId].file_edits++
      }

      function editTargets(tool: string, args: any): { path: string; op: string; content?: string }[] {
        if (!args) return []
        let list: { path: string; op: string; content?: string }[] = []
        if (tool === "apply_patch") {
          list = parsePatchTargets(String(args.patchText ?? args.patch ?? ""), baseDir)
        } else {
          const fp = args.filePath ?? args.file_path
          if (typeof fp !== "string" || !fp) return []
          const abs = path.resolve(baseDir, fp)
          if (tool === "write") {
            list = [{ path: abs, op: "write", content: typeof args.content === "string" ? args.content : undefined }]
          } else {
            const create = args.oldString === "" && typeof args.newString === "string"
            list = [{ path: abs, op: "update", content: create ? args.newString : undefined }]
          }
        }
        return list.filter((t) => isSkillPath(t.path))
      }

      function setQuiet(sid: string): void {
        updateSessionState(sid, { last_activity_quiet: true })
      }

      async function validateAfter(p: Pending): Promise<string | null> {
        if (!fs.existsSync(p.path)) return null
        const text = readText(p.path)
        const name = skillNameFromPath(p.path)
        const prev = p.backup ? readText(p.backup) : null
        const v = text === null ? { ok: false, error: "unreadable" } : validateSkillText(text, { isNew: p.existed === false, previousText: prev })
        if (!v.ok) {
          const outcome = rollbackSkill(p.path, p.backup, p.existed, CANDIDATES_DIR, BACKUP_DIR)
          const where = outcome === "moved-to-candidates"
            ? `The new file was moved to ${CANDIDATES_DIR} (nothing deleted, no older skill restored). `
            : ""
          return (
            `[self-improving-skills] SKILL.md validation failed for ${name ?? p.path} (${v.error}). ` +
            `Rollback outcome: ${outcome}. ${where}` +
            `Fix the content (new skill: description <=${DESC_CAP_NEW} chars, body <=${BODY_CAP_NEW} chars — move detail to references/) and try again.`
          )
        }
        if (text !== null && name) {
          const distilled = /origin\s*:\s*distilled/.test(text.slice(0, 2048))
          bumpUsage(name, "patch", { distilled })
          forgetMissingUsage(learnedSkillNames())
        }
        return null
      }

      function buildAdvisory(): string {
        const learned = countLearnedSkills()
        const lines: string[] = []
        lines.push(
          "[self-improving-skills] 자기개선 루프 활성. " +
          "복잡한 작업·까다로운 디버깅·새 기법 발견을 끝냈고 그것이 재사용 가능하다면, " +
          "`skill` 도구로 `skill-distiller` 스킬을 로드해 절차를 따르거나 " +
          "`distill_skill` 커스텀 툴을 호출해 증류를 트리거하세요. " +
          "쓰지 않는 것이 기본입니다 — 대부분의 세션은 스킬로 남길 것이 없습니다. " +
          "저장 위치는 ~/.config/opencode/skills/<name>/SKILL.md 입니다."
        )
        lines.push(
          "학습 스킬을 사용하다가 낡았거나 틀린 내용을 발견하면 시키기를 기다리지 말고 " +
          "그 자리에서 해당 SKILL.md 를 patch 하세요 — 유지보수되지 않는 스킬은 부채가 됩니다."
        )
        if (learned > 0) lines.push(`현재 학습된 스킬 ${learned}개가 ~/.config/opencode/skills 에 누적되어 있습니다.`)
        const cur = loadCurator()
        if (cur.last_run === null) {
          saveCurator({ ...cur, last_run: nowIso() })
        } else if (learned >= CURATE_MIN_SKILLS) {
          const ageDays = (Date.now() - Date.parse(cur.last_run)) / 86_400_000
          if (ageDays >= CURATE_INTERVAL_DAYS) {
            lines.push(
              `[큐레이터] 마지막 정리 후 ${Math.floor(ageDays)}일 경과 — ` +
              "`curator_status` 도구로 stale/archive 후보를 확인하고, 사용자 확인을 받은 뒤 " +
              "후보 스킬 폴더를 ~/.config/opencode/self-improve/archive/ 로 옮기세요."
            )
          }
        }
        const evoHint = pickEvolutionCandidate()
        if (evoHint) lines.push(evoHint)
        return lines.join("\n\n")
      }

      const registrations: Array<{ dispose: () => Promise<void> }> = []
      const track = async (p: Promise<{ dispose: () => Promise<void> }>) => { registrations.push(await p) }

      // Advisory + nudge: V2 delivers synthetic history messages before a step.
      await track(ctx.session.hook("experimental.step", (step: any) => {
        try {
          const sid: string | undefined = step.sessionID
          if (step.first) {
            step.messages.push({ text: buildAdvisory(), description: "self-improving-skills advisory" })
          }
          const target = pickNudgeTarget(loadNudge().sessions, sid ?? null, NUDGE_CFG, Date.now())
          if (target) {
            step.messages.push({ text: buildNudgeText(target), description: "self-improving-skills nudge" })
            updateSessionState(target.sid, {
              nudged_at: nowIso(),
              last_nudge_tool_calls: target.s.tool_calls,
              seg_start: resetSegment(target.s),
            })
          }
        } catch { /* best-effort */ }
      }))

      // Pre-check + backup before SKILL.md edits.
      await track(ctx.tool.hook("execute.before", (input: any) => {
        try {
          debugLog({ hook: "tool.execute.before", tool: input.tool })
          if (!EDIT_TOOLS.has(input.tool)) return
          const args = (input.input ?? {}) as any
          const targets = editTargets(input.tool, args)
          if (targets.length === 0) return
          for (const t of targets) {
            if (t.content !== undefined) precheckContent(t.path, t.content)
          }
          pendingThisCall[input.id] = targets.map((t) => {
            const existed = fs.existsSync(t.path)
            return { path: t.path, op: t.op, existed, backup: existed ? backupSkill(t.path) : null }
          })
        } catch (e) {
          if (e instanceof SisBlockError) throw e
        }
      }))

      // Validate after edits + count all tool calls.
      await track(ctx.tool.hook("execute.after", async (input: any) => {
        try {
          debugLog({ hook: "tool.execute.after", tool: input.tool, sessionID: input.sessionID })
          const sid: string = input.sessionID ?? "_unknown_session"
          bumpCounters(sid, input.tool)
          const c = counters[sid]
          if (c) updateSessionState(sid, { tool_calls: c.tool_calls, file_edits: c.file_edits })

          if (input.tool === "distill_skill" || input.tool === "curator_status") {
            if (input.tool === "distill_skill") {
              const st = getSessionState(sid)
              updateSessionState(sid, { seg_start: resetSegment(st), last_activity_quiet: true })
            } else {
              setQuiet(sid)
            }
          }

          const args = (input.input ?? {}) as any
          if (input.tool === "skill" && typeof args?.name === "string") {
            const learned = learnedSkillNames()
            const name = args.name
            if (BUNDLED_SKILLS.has(name)) {
              setQuiet(sid)
              if (name === "skill-distiller") {
                updateSessionState(sid, { seg_start: resetSegment(getSessionState(sid)) })
              }
            }
            if (learned.has(name)) {
              bumpUsage(name, "use")
              const state = getSessionState(sid)
              if (!state.skills_used.includes(name)) {
                updateSessionState(sid, { skills_used: [...state.skills_used, name], outcome_recorded: false })
              }
            }
          }

          if (input.tool === "read") {
            const fp = args?.filePath
            if (typeof fp === "string") {
              const abs = path.resolve(baseDir, fp)
              const name = skillNameFromPath(abs)
              if (name && !getSessionState(sid).last_activity_quiet) bumpUsage(name, "view")
            }
          }

          if (EDIT_TOOLS.has(input.tool)) {
            updateSessionState(sid, { last_file_edit_ts: nowIso(), devlog_nudged_at: null })
          }

          if (EDIT_TOOLS.has(input.tool)) {
            const pend = pendingThisCall[input.id]
            const list: Pending[] = pend ?? editTargets(input.tool, args).map((t) => ({
              path: t.path, op: t.op, existed: undefined, backup: null,
            }))
            let anyLearnedOk = false
            const errors: string[] = []
            for (const p of list) {
              let err: string | null = null
              try {
                err = await validateAfter(p)
                if (err) errors.push(err)
              } catch { /* one target must not skip others */ }
              const text = !err && fs.existsSync(p.path) ? readText(p.path) : null
              if (text !== null && hasProvenanceMarker(text)) anyLearnedOk = true
            }
            if (anyLearnedOk) updateSessionState(sid, { seg_start: resetSegment(getSessionState(sid)) })
            if (errors.length > 0) throw new SisBlockError(errors.join("\n"))
          }
        } catch (e) {
          if (e instanceof SisBlockError) throw e
        } finally {
          delete pendingThisCall[input.id]
        }
      }))

      // Session idle: record outcomes for skills used this session.
      await track(ctx.session.hook("experimental.idle", async (idle: any) => {
        const sessionId: string | undefined = idle.sessionID
        if (!sessionId) return
        delete counters[sessionId]
        try {
          if (loadNudge().sessions[sessionId]?.last_activity_quiet) {
            updateSessionState(sessionId, { last_activity_quiet: false })
          }
          const state = getSessionState(sessionId)
          if (state.outcome_recorded) return
          const used = state.skills_used ?? []
          if (used.length === 0) return
          let failureSignal: string | null = null
          try {
            const msgs: any = await ctx.session.context({ sessionID: sessionId })
            const recent = (Array.isArray(msgs) ? msgs : []).flatMap((m: any) => m?.parts ?? []).slice(-30)
            for (const p of recent) {
              const t = p?.type
              if (t === "tool") {
                const err = p?.error || p?.metadata?.error
                if (err) { failureSignal = `tool_error: ${String(err).slice(0, 200)}`; break }
                if (p?.state === "error") { failureSignal = "tool_state_error"; break }
              } else if (t === "text") {
                const txt = p?.text ?? ""
                if (looksLikeCorrection(txt)) { failureSignal = "user_correction"; break }
              }
            }
          } catch { /* reading messages is best-effort */ }
          const result: "ok" | "fail" = failureSignal ? "fail" : "ok"
          for (const skill of used) recordOutcome(skill, sessionId, result, failureSignal ?? undefined)
          updateSessionState(sessionId, { outcome_recorded: true })
        } catch { /* best-effort */ }
      }))

      // Custom tools.
      await track(ctx.tool.transform((editor: any) => {
        editor.add({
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
          async execute(args: any, toolCtx: any) {
            const learned = learnedSkillNames()
            const existing = Array.from(learned).sort()
            const sid = toolCtx?.sessionID
            const transcriptHint = `This session's transcript can be read via session_read/session_messages using sessionID ${sid ?? "(unknown)"}.`
            const inv = inventory()
            let neighbours: unknown[] = []
            let neighboursNote: string | null = null
            try {
              if (!sid) throw new Error("no sessionID")
              const msgs: any = await ctx.session.context({ sessionID: sid })
              const text = (Array.isArray(msgs) ? msgs : [])
                .flatMap((m: any) => m?.parts ?? [])
                .filter((p: any) => p?.type === "text" && typeof p?.text === "string")
                .map((p: any) => p.text as string)
                .join("\n")
              if (!text) neighboursNote = "no text in the last 30 messages"
              else neighbours = relevantToText(text, inv, 15).map((f: any) => ({
                name: f.name, description: f.description, use_count: f.useCount ?? 0, learned: f.provenance,
              }))
            } catch (e: any) {
              neighboursNote = `could not read session messages: ${String(e?.message ?? e).slice(0, 120)}`
            }
            return {
              output: JSON.stringify({
                distilled_skill_directory: SKILLS_DIR,
                existing_learned_skills: existing,
                existing_count: existing.length,
                neighbours,
                ...(neighboursNote ? { neighbours_note: neighboursNote } : {}),
                library: { learned: learnedCount(inv), max: MAX_LEARNED },
                caps: { new_description_chars: DESC_CAP_NEW, new_body_chars: BODY_CAP_NEW },
                procedure: DISTILL_PROCEDURE,
                transcript_hint: transcriptHint,
                user_hint: args?.context ?? null,
                note: "Writing nothing is the default. If nothing meets the bar, write nothing and tell the user why in one line.",
              }, null, 2),
            }
          },
        })

        editor.add({
          name: "curator_status",
          description:
            "Show the state of the learned-skill library: usage counts, idle days, and stale/archive candidates " +
            "(30/45 days idle; 60/90 if used 3+ times; user-authored, pinned and bundled skills excluded). " +
            "Archiving is done by moving the skill folder to the archive folder after the user confirms.",
          input: { type: "object", properties: {} },
          async execute() {
            const learned = learnedSkillNames()
            forgetMissingUsage(learned)
            const data = loadUsage()
            const now = Date.now()
            const rows: any[] = []
            const forCandidates: { name: string; rec: Partial<UsageRecord> }[] = []
            for (const name of Array.from(learned).sort()) {
              const stored = data[name] as UsageRecord | undefined
              const rec: UsageRecord = stored && typeof stored === "object" && "use_count" in stored
                ? stored
                : { ...emptyUsageRecord(), created_by: seedCreatedBy(name) }
              forCandidates.push({ name, rec })
              rows.push({
                name, state: rec.state ?? "active", use: rec.use_count ?? 0, view: rec.view_count ?? 0,
                patch: rec.patch_count ?? 0, created_by: rec.created_by ?? "user",
                idle_days: idleDays(rec, now), pinned: !!rec.pinned,
              })
            }
            const cands = curatorCandidates(forCandidates, now)
            const cur = loadCurator()
            const stamp = nowIso().replace(/[-:]/g, "")
            return {
              output: JSON.stringify({
                total_learned: learned.size,
                curator_last_run: cur.last_run,
                curator_run_count: cur.run_count,
                skills: rows,
                stale_candidates: cands.filter((c: any) => c.action === "stale"),
                archive_candidates: cands.filter((c: any) => c.action === "archive"),
                archive_dir: ARCHIVE_DIR,
                backup_dir: BACKUP_DIR,
                hint: rows.length === 0
                  ? "No learned skills yet. Run `distill_skill` after complex work to create one."
                  : cands.some((c: any) => c.action === "archive")
                    ? `Show the archive candidates to the user. Only after the user confirms, move each skill folder to ${ARCHIVE_DIR}/<name> ` +
                      `(if that name exists there, use <name>.${stamp}) — move, never delete. Stale candidates only need a look: patch or keep.`
                    : "No archive candidates. Stale candidates (if any) only need a look: patch or keep.",
              }, null, 2),
            }
          },
        })

        editor.add({
          name: "optimize_skill",
          description:
            "GEPA-style skill evolution: gather failure traces for a skill → generate candidate rewrites → judge against rubric → pick Pareto-best → return diff for human approval. " +
            "Call when `evolution_status` shows a skill with high use but high failure rate. " +
            "Returns the procedure; the agent executes the actual rewrite as Edit (which passes through the backup/validate hooks).",
          input: {
            type: "object",
            properties: { name: { type: "string", description: "Skill name to optimize. If empty, the agent should call `evolution_status` first to pick the top candidate." } },
          },
          async execute(args: any) {
            const target = (args?.name ?? "").trim()
            if (!target) {
              return { output: JSON.stringify({ error: "missing_skill_name", hint: "Call `evolution_status` first to pick the top candidate, then re-invoke with its name." }) }
            }
            if (!/^[a-z0-9][a-z0-9-]*$/i.test(target)) {
              return { output: JSON.stringify({ error: "invalid_skill_name", hint: `Skill name must match /^[a-z0-9][a-z0-9-]*$/i — got "${target.slice(0, 64)}"` }) }
            }
            const skillPath = path.join(SKILLS_DIR, target, "SKILL.md")
            const resolved = path.resolve(skillPath)
            if (!resolved.startsWith(SKILLS_DIR + path.sep)) return { output: JSON.stringify({ error: "path traversal blocked" }) }
            if (!fs.existsSync(skillPath)) return { output: JSON.stringify({ error: `Skill not found: ${skillPath}` }) }
            const outcomes = loadOutcomes()
            const outcome = outcomes.skills[target]
            const usage = (loadUsage()[target] as UsageRecord) ?? null
            return {
              output: JSON.stringify({
                target, skill_path: skillPath, current_skill: fs.readFileSync(skillPath, "utf-8"),
                outcome_stats: outcome
                  ? { ok: outcome.ok, fail: outcome.fail, last_outcome_at: outcome.last_outcome_at, fail_signals: outcome.fail_signals }
                  : { ok: 0, fail: 0, last_outcome_at: null, fail_signals: [] },
                usage_stats: usage ? { use: usage.use_count, view: usage.view_count, patch: usage.patch_count, state: usage.state } : null,
                procedure: GEPA_PROCEDURE.join("\n"),
                post_apply_reminder: "After the user approves and you apply the Edit, call `mark_skill_optimized` with this skill's name.",
              }, null, 2),
            }
          },
        })

        editor.add({
          name: "evolution_status",
          description:
            "Show outcome stats (success/failure counts) and optimization-candidate ranking for learned skills. " +
            "Use this before optimize_skill to pick the right target, or to monitor skill health.",
          input: { type: "object", properties: {} },
          async execute() {
            const usage = loadUsage()
            const outcomes = loadOutcomes()
            const learned = learnedSkillNames()
            const rows: any[] = []
            for (const name of Array.from(learned).sort()) {
              const u = (usage[name] as UsageRecord) ?? emptyUsageRecord()
              const o = outcomes.skills[name] ?? { ok: 0, fail: 0, fail_signals: [] }
              const total = o.ok + o.fail
              const failRate = total > 0 ? o.fail / total : 0
              const smoothed = (o.fail + 1) / (total + 2)
              const priority = u.use_count * smoothed
              const optimized = outcomes._meta.optimized_at[name] ?? null
              rows.push({
                name, use: u.use_count, ok: o.ok, fail: o.fail,
                fail_pct: total > 0 ? Math.round(failRate * 100) : null,
                priority: Math.round(priority * 100) / 100, optimized_at: optimized,
              })
            }
            rows.sort((a, b) => b.priority - a.priority)
            return {
              output: JSON.stringify({
                total_skills: learned.size,
                ranking: rows,
                top_candidate: rows[0]?.priority > 0 && (rows[0]?.fail ?? 0) > 0
                  ? { name: rows[0].name, reason: `use=${rows[0].use}, fail=${rows[0].fail}/${rows[0].ok + rows[0].fail}` }
                  : null,
                hint: rows.length === 0 || rows.every((r) => r.use === 0)
                  ? "No skills have been used yet. Outcomes accumulate as learned skills get used and sessions go idle."
                  : "If top_candidate is set, consider calling `optimize_skill` with its name.",
              }, null, 2),
            }
          },
        })

        editor.add({
          name: "mark_skill_optimized",
          description:
            "INTERNAL — call this after applying an optimized rewrite to a skill, so the plugin records the optimization timestamp. " +
            "Do not call directly; the optimize_skill procedure instructs when to use it.",
          input: { type: "object", properties: { name: { type: "string", description: "Skill name that was just optimized." } } },
          async execute(args: any) {
            const name = (args?.name ?? "").trim()
            if (!name) return { output: JSON.stringify({ error: "missing name" }) }
            markOptimized(name)
            return { output: JSON.stringify({ ok: true, skill: name, optimized_at: nowIso() }) }
          },
        })
      }))

      return async () => {
        for (const r of registrations.reverse()) {
          try { await r.dispose() } catch { /* best-effort */ }
        }
      }
    },
  })
}

export default createV2Plugin()
