# opencode-self-improving-skills

An [opencode](https://opencode.ai) plugin that adds a **Hermes-style self-improvement loop** — the opencode port of [`UniM0cha/claude-self-improving-skills`](https://github.com/UniM0cha/claude-self-improving-skills) (Claude Code) + [`okdk7788/skill-evolution`](https://github.com/okdk7788/skill-evolution) (Claude Code companion), fused into a single TypeScript plugin because opencode's plugin model is natively JS/TS.

Modeled on [Nous Research's Hermes Agent](https://hermes-agent.org/) self-evolution mechanism.

## What it does

A 6-stage loop runs **entirely in the background**, no user intervention required to fire:

1. **TRIGGER** — every LLM call, `experimental.chat.system.transform` injects an advisory. When a session has done substantial work since the last nudge or distillation (≥40 tool calls AND ≥3 file edits in that segment, or ≥80 tool calls with no edits at all), a synthetic last message tells the agent to distill — or to say in one line why not. The counters restart after every nudge, every `distill_skill` call and every learned SKILL.md that passes validation, so there is no separate re-nudge interval.

2. **REVIEW** — the sibling `skill-distiller` skill (loaded via the `skill` tool) holds the decision procedure: patch existing > patch umbrella > add supporting file > create new class-level skill only as last resort.

3. **STORE** — writes go to `~/.config/opencode/skills/<name>/SKILL.md`. `tool.execute.before` backs up the prior file and refuses a bad *new* skill before it is written (`write`, `apply_patch` Add File); `tool.execute.after` validates and rolls back (`edit`, `apply_patch`). Rules: a new skill's description ≤300 characters (folded `>-`/`|` descriptions counted in full) and body ≤20,000 characters; an existing skill whose description is already over 300 may not grow it; a new skill with the plugin's provenance marker that is too similar to an existing one (name Jaccard ≥0.5 or description Jaccard ≥0.4) is blocked and kept in `self-improve/candidates/<name>/` — the error tells the agent to patch the existing skill; the learned-skill library is capped (default 100). A body-only patch skips similarity checks. Adding provenance to an existing skill uses the same checks as creation. Changing a learned skill's description triggers a duplicate check, even if the edit also removes provenance. If an invalid *new* file is caught after the write, it is moved to `candidates/` — an older backup of the same name is never put back, and nothing is deleted.

4. **DISCOVER** — opencode rescans the skills dir at session start; new skills appear automatically next session.

5. **MEASURE** — `session.idle` records outcome (success/failure proxy) per learned skill used this session, by scanning the messages after the skill was first called for tool error states, failed shell commands (non-zero exit, except exit 1 from search and test commands such as `grep`, `diff` or `[`) and user-correction phrases (Korean + English, user text only). A correction that opens the next user turn also turns that outcome into a failure. Because phrase matching only catches unmistakable wording, the system prompt also asks the model, in the turn after a skill was used, to call `report_skill_correction` with the user's words; the plugin records it only if that quote is really in what the user wrote since the skill's turn. Only the last result of each shell command (same text and working directory) counts, and when shell commands are the only reason for a failure, passing them in a later turn turns it back into a success; after that, a new failure counts only in a turn that uses the skill again. Any other failure is never overwritten by a later success in the same session. Stored in `skill_outcomes.json`. This is the **GEPA reward signal** that the upstream acquisition-only plugin was missing.

6. **EVOLVE** — `pickEvolutionCandidate()` runs on every chat turn. When a learned skill crosses `use ≥ 2 AND fail ≥ 1`, the advisory surfaces `[진화 후보]` and the agent autonomously calls `optimize_skill(name=…)` to run a GEPA-style loop: gather failure traces → generate candidate rewrites → judge against rubric → Pareto-select → diff for **human approval** (never auto-applied).

## Install

### From this repo (headless / TUI)

opencode loads only the top-level `*.ts` / `*.js` files of `~/.config/opencode/plugins/` as plugins, so cloning the repo there is not enough — a one-line shim file at the top level loads it.

```bash
# 1. clone next to the plugins (a sub-folder is NOT scanned for plugins)
git clone https://github.com/okdk7788/opencode-self-improving-skills.git \
  ~/.config/opencode/plugins/self-improving-skills

# 2. shim: the top-level file opencode actually loads
cat > ~/.config/opencode/plugins/self-improving-skills.ts <<'EOF'
export { SelfImprovingSkills, default } from "./self-improving-skills/index.ts"
EOF

# 3. copy the companion skills
cp -r ~/.config/opencode/plugins/self-improving-skills/skills/* \
  ~/.config/opencode/skills/
```

Restart opencode and the loop is live. No `opencode.json` change is needed.

### Upgrading from 0.1.x

`git pull` in the clone, then **copy `skills/` again** (step 3) — the bundled `skill-distiller` skill changed (writing nothing is the default; new-skill bars; 300-character descriptions). The plugin and the skill must match, otherwise the agent keeps following the old instructions. State files are read as before; the new fields are optional. See `CHANGELOG.md`.

### Verify

After restart, ask the agent: *"call the `evolution_status` tool"*. It should return JSON with `total_skills`, `ranking`, `top_candidate`. If `total_skills === 0`, that's correct — no skills have been distilled yet.

## Custom tools exposed

The plugin registers these tools (callable by the agent, no user prompt needed for the autonomous ones):

| Tool | Autonomous? | Purpose |
|---|---|---|
| `report_skill_correction` | ✅ (asked by the system prompt after a skill was used) | Record that the user corrected the previous result, with their exact words |
| `distill_skill` | ✅ (via system-prompt nudge) | Trigger the distillation procedure |
| `curator_status` | on-demand | Show learned skills + usage + idle days, and stale/archive candidates (see below) |
| `optimize_skill` | ✅ (via evolution-candidate nudge) | Run GEPA-style evolution for one skill |
| `evolution_status` | on-demand | Show outcome stats + optimization ranking |
| `mark_skill_optimized` | internal | Stamp `optimized_at` after applying a rewrite |

## Skills shipped

Two companion skills under `skills/`:

- **`skill-distiller`** — acquisition axis. Decision procedure for capturing reusable techniques as `SKILL.md`. Includes anti-patterns (one-off narratives, environment-specific workarounds, negative tool claims) and the frontmatter format contract.
- **`optimize-skill`** — evolution axis. GEPA-style measured improvement grounded in failure traces. 5-stage: collect evidence → generate candidates → judge (LLM-as-judge) → Pareto-select → human-gated apply.

Both skills carry `metadata.provenance: self-improving-skills` so the plugin's curator counter can find them.

## State

All persistent state lives under `~/.config/opencode/self-improve/`:

```
self-improve/
├── skill_usage.json         # per-skill use/view/patch counts + state machine
├── skill_outcomes.json      # per-skill ok/fail outcomes + fail_signals + optimized_at
├── nudge_state.json         # per-session counters + nudged_at + outcome_recorded
├── curator_state.json       # last_run timestamp + run_count
├── backups/                 # auto-backups of every SKILL.md edit (10 per skill max)
├── candidates/              # new skills the similarity gate blocked, or invalid new files (kept, never deleted)
├── archive/                 # skills the user agreed to retire (moved here by the agent)
└── logs/                    # only with SIS_DEBUG=1
```

## Configuration (env vars)

| Var | Default | Purpose |
|---|---|---|
| `SIS_DISTILL_THRESHOLD` | `40` | Tool calls since the last nudge / distillation before the nudge fires (original: `analyze_turn.py`) |
| `SIS_MIN_FILE_EDITS` | `3` | File edits in the same segment (original: `analyze_turn.py`) |
| `SIS_DISTILL_READONLY_THRESHOLD` | `80` | Tool calls in a segment with **0** edits — nudges to distill investigation/debugging technique. `0` turns it off |
| `SIS_MAX_LEARNED_SKILLS` | `100` | Cap on learned skills, including existing entries that gain provenance. Edits to already learned skills do not consume another slot |
| `SIS_CURATE_MIN_SKILLS` | `8` | Learned-skill count for curation hint |
| `SIS_CURATE_INTERVAL_DAYS` | `7` | Days between auto-curator hints |

`SIS_RENUDGE_INTERVAL` (0.1.x) is gone and no longer read: the segment restart replaces it. Set `SIS_DEBUG=1` to append a per-call debug log to `self-improve/logs/plugin-debug.log` (off by default; it used to grow without limit).

The evolution trigger has hard-coded thresholds (`use ≥ 2`, `fail ≥ 1`, 24h cooldown) — open an issue if you want them configurable.

## Curation (`curator_status`)

The tool computes the candidates; **nothing is moved automatically**. A learned skill is a *stale* candidate after 30 idle days and an *archive* candidate after 45 (60 / 90 if it was used 3+ times). Skills written by the user, pinned skills and the bundled `skill-distiller` / `optimize-skill` are never candidates. "Idle" is the most recent of the last use (`skill` tool), the last view (`read` of its SKILL.md) and the last patch by someone other than the distiller (a patch to a file marked `origin: distilled` is maintenance, not activity; edits are not counted as views, and neither is anything done while the distiller or curator is running). After the user confirms, the agent moves the skill folder to `~/.config/opencode/self-improve/archive/<name>` (`<name>.<YYYYmmddTHHMMSSZ>` if taken) — the archive lives outside `skills/` because opencode scans `skills/**/SKILL.md` recursively. A skill found there is recorded as archived (no "(deleted)"), and one that comes back is active again.

## Concurrent edits

Managed edits require `node:sqlite` (tested on Node 22.23.4). Without it, the plugin still loads but refuses managed edits. The hooks reserve each managed `skills/<name>/SKILL.md` with `edit-<hash>.sqlite` under `self-improve/`. Additions, partial edits and changes to description or provenance also reserve `new-skill-gate.sqlite`. Retry a busy call after the other edit finishes. These locks coordinate plugin instances on the same machine, not shell commands or external editors.

A patch can add several skills. Submit additions of learned skills separately from updates to existing skills. Move or delete managed entries outside these edit hooks. After the host writes, the plugin validates the batch against one inventory. On rejection or an explicit tool failure it tries to restore all changed managed targets and reports each outcome. The V1 SDK does not require a failure status. Idle and disposal have no tool result channel, so recovery diagnostics go to the plugin log. Inspect missing or replaced targets manually. Session idle and plugin disposal validate outstanding edits before releasing reservations. With no completion callback, valid changes stay in place but do not count as successful edits. If the host emits neither an after hook nor idle, reservations remain until disposal or exit. A crash releases locks but cannot undo a partial host write. Check the active files against `backups/` before retrying an interrupted edit.

## Limits

- The similarity gate tokenizes English/digit words only. Two skills with Korean descriptions are not compared by description; only name overlap (hyphen-separated English tokens) catches them. Mixed or English descriptions work fully.
- Relative paths in `apply_patch` headers are resolved against the plugin's working directory (`directory`); this has not been verified against every opencode version.
- Recorded correction signals keep up to 160 characters of the user's message in `skill_outcomes.json`.
- `report_skill_correction` depends on the model calling it. The model has to say whether the message is about the previous result (`about`); if it is not, or if the report comes after the first step of the turn, nothing is recorded. When the model does not call the tool, text patterns decide alone. The quote check proves the words are the user's, not that they are a correction.
- Correction and shell-failure detection are heuristics. Generic requests such as "fix this" are not treated as corrections, a command rerun with different text is not recognised as the same one, and a next-turn correction is missed if the previously scored message is no longer visible (e.g. after compaction).
- A nudge delivered through `context` is not stored in the conversation history.
- The distiller/user distinction for patches rests on `origin: distilled` in the file, so a user patch made through the agent to a distilled skill is counted as the distiller's.

## How this maps to the Claude Code originals

| Claude Code | opencode | Notes |
|---|---|---|
| `Stop` hook (nudge) | `experimental.chat.system.transform` | Fires every LLM call, more frequent than Claude's per-turn Stop |
| `SessionStart` hook | same hook | First call seeds the curator clock |
| `PreToolUse Write\|Edit` (backup) | `tool.execute.before` | SKILL.md auto-backup |
| `PostToolUse Write\|Edit` (validate/rollback) | `tool.execute.after` | Frontmatter check + atomic rollback |
| `Stop` hook (outcome recorder) | `event: session.idle` | Records success/failure per skill used |
| `skill-distiller` subagent | `skill-distiller` skill | opencode: skills ARE the subagent mechanism |
| `/distill-skill`, `/optimize-skill`, `/evolution-status`, `/curator-status` slash commands | custom tools | Same procedures, different invocation surface |
| `/curate-skills` | `curator_status` + agent moves the folder after confirmation | No archive command in opencode; no file-moving code in the plugin |
| `validate_skill.py`, `skill_similarity.py`, `skill_guard.py` | `core.ts`, `similarity.ts`, hooks | Same 300 / 20,000 caps and 0.5 / 0.4 thresholds; same tokenizer and stemmer (ported 1:1) |

## Upstream compatibility boundary

This directory is the OpenCode adapter and is intentionally separate from the
Claude Code upstream plugin under `~/.claude/plugins/`. Upstream updates can
change the distillation threshold, tool names, transcript shapes, Hook event
names, or storage conventions. When updating the upstream plugin, re-check
`EDIT_TOOLS`, `resolveSessionId`, the `session.idle` handler, and the
`~/.config/opencode/skills/` storage path before assuming the adapter still
counts edits and emits nudges correctly.

The `apply_patch` tool is included in `EDIT_TOOLS` because it is OpenCode's
native file-edit operation; without it, a session can accumulate many tool
calls while its file-edit count remains zero and the distillation threshold
never fires.

## Development

```bash
npm install
npm test          # node --test test/*.test.ts (Node 24+, runs .ts directly)
npm run typecheck
```

Pure logic is in `core.ts` and `similarity.ts`; the SDK-independent loop is in `shared.ts`, with thin V1 (`index.ts`) and V2 (`index-v2.ts`) adapters. `index.ts` exports only the plugin. Tests point `HOME` at a temp dir, so they never touch real state files.

## Why TypeScript, not Python (like the Claude original)

The Claude originals shell out to Python scripts via bash hooks. opencode plugins are natively TS/JS — writing the logic in TS means:
- No external Python dependency, no shell-out overhead
- Direct file I/O via Node `fs`
- Direct SDK access (`client.session.messages()`) for outcome detection
- One language, one runtime, easier to maintain

## Design principles (inherited from upstream)

- **Never auto-commit.** Distillation logic is automatic; the actual SKILL.md write passes through validation+rollback. Evolution logic is automatic; the actual rewrite requires human approval.
- **Declining is a valid outcome.** Most sessions produce nothing worth capturing. The plugin's anti-pattern list filters one-off narratives, environment-specific workarounds, and negative tool claims.
- **Coarse but honest attribution.** Outcome is a "did the segment end clean?" signal, not proof of causation. Failures are only counted *after* a skill's use.
- **No data ⇒ no evolution.** Without outcome traces, `optimize_skill` stops rather than guessing.

## License

MIT — same as both upstream repos.

## Acknowledgments

- [`UniM0cha/claude-self-improving-skills`](https://github.com/UniM0cha/claude-self-improving-skills) (이정윤 / samton-inc) — the original acquisition + curator loop for Claude Code
- [`okdk7788/skill-evolution`](https://github.com/okdk7788/skill-evolution) — the GEPA-style evolution companion for Claude Code
- [Nous Research Hermes Agent](https://hermes-agent.org/) — the conceptual source for self-evolving agents with DSPy + GEPA

## OpenCode V2

OpenCode V2 replaced the V1 plugin hooks (`experimental.chat.*.transform`,
`tool.execute.*`, `event`) with `setup(ctx)` and domain hooks. The V2 adapter
lives in `index-v2.ts` (exported as `./v2` and `./server`) and exposes the same loop through:

- `session.hook("context")` for the advisory system part and `session.hook("experimental.step")` for nudge messages; where the host has no step hook (e.g. 2.5.1), `context` appends the nudge to the request and keeps it at the same position until idle
- `tool.hook("execute.before" / "execute.after")` for backup, validation and telemetry (write/edit/apply_patch/patch tool names and both `filePath`/`path` argument styles are accepted)
- `session.hook("experimental.idle")` for outcome recording (V2 does not emit idle after interruption, failure or manual compaction, so those sessions are not scored)
- `tool.transform` for the six custom tools

Storage, validation, similarity and evolution logic lives in `shared.ts`,
which imports neither SDK; the V1 (`index.ts`) and V2 (`index-v2.ts`)
entrypoints are thin adapters over it.

### Loading on OpenCode V2

OpenCode V2 scans `~/.config/opencode/plugins/` for directories as well as
top-level files, and loads a directory through its `package.json` `./server`
export, which points at `index-v2.ts`. With the repo cloned as in
[Install](#install), V2 picks up the adapter by itself:

```bash
# V2 loads the cloned directory itself; the V1 shim is not a V2 plugin
rm ~/.config/opencode/plugins/self-improving-skills.ts
```

To load it from somewhere else, list the cloned directory by absolute path:

```jsonc
{
  "plugins": ["/absolute/path/to/self-improving-skills"]
}
```

Do not list it by a bare package name such as `"self-improving-skills"`:
the package is not published on npm, and V2 installs bare names from npm.

On V1, keep loading `index.ts` through the shim. V1 also reads the `./server`
export, so pointing a V1 `plugin` entry at the directory itself would load the
V2 adapter, which V1 cannot run.

The V1 entrypoint keeps its original hook behaviour and export shape.

## Development layout

- `shared.ts`: SDK-independent loop, state, validation, telemetry and tool bodies
- `index.ts`: V1 adapter (`experimental.chat.*`, `tool.execute.*`, `event`)
- `index-v2.ts`: V2 adapter (`setup(ctx)`, session/tool hooks, `tool.transform`)
- `npm run typecheck` checks V1; `npm run typecheck:v2` checks the V2 adapter
