# Changelog

## Unreleased

### Added
- OpenCode V2 adapter (`index-v2.ts`, exported as `./v2` and `./server`) over a shared, SDK-independent loop (`shared.ts`); `index.ts` stays the V1 entrypoint. Contributed by HouMinXi.
- The `patch` tool and `path` arguments are treated as edits, and V2 `skill` calls (`id`) are recorded as skill use.
- `report_skill_correction` tool: after a skill's turn, the model can report the user's correction with a quote that the plugin checks against the user's message. It asks whether the user would have sent the message had the result been right, so a bare symptom ("it returns an empty string") counts, and has the model name what the message is about, so trouble in another system does not.
- On V2 the plugin tools are registered as direct tools (`codemode: false`), as on V1, instead of only inside Code Mode.

### Changed
- Correction signals now carry the user's words (`user_correction: …`).
- Evolution-candidate and DEVLOG hints stay in the advisory until the turn goes idle, not for one model call only.
- Outcome scoring now catches tool errors reported in the tool state (`state.status === "error"`), which the V1 check never matched, and scans all parts of the last 30 messages instead of the last 30 parts. Expect more `fail` outcomes, and so more evolution candidates, on V1 too.
- Errors the plugin raises itself (a refused or rolled-back SKILL.md) no longer count as a failure of the skill in use.
- State files and backups are written with owner-only permissions.

### Fixed
- Nudges now reach hosts without the `experimental.step` hook (e.g. OpenCode 2.5.1), through the `context` hook.
- Korean user corrections are detected (the old `\b` patterns never matched), and English "no"/"wrong" no longer match ordinary sentences. Assistant and synthetic text is ignored.
- A correction in the next user turn now counts against the skill used in the previous one; a failure is not overwritten by a later success, and using a skill again scores it again.
- Only activity after a skill's use is scored, and outcome recording is deferred when messages cannot be read.
- Shell commands with a non-zero exit code count as failures, except exit 1 from search and test commands.
- A shell failure is dropped when the same command later passes in the session, including in a later turn.
- V1 reads the last 200 messages (was 30), so the start of a long turn is not cut off.

## 0.2.0

Ports the Claude Code original's 0.10 → 0.18.2 changes for the distillation loop (`claude-code-self-improving-skills`).

### Changed
- Thresholds: `SIS_DISTILL_THRESHOLD` 12 → 40, `SIS_MIN_FILE_EDITS` 2 → 3, counted per segment (since the last nudge, `distill_skill` call, or validated learned SKILL.md) instead of cumulatively.
- New `SIS_DISTILL_READONLY_THRESHOLD` (80; 0 = off): a segment with no edits and 80 tool calls prompts to distill investigation technique.
- `SIS_RENUDGE_INTERVAL` removed (no longer read).
- New skills: description ≤300 characters, body ≤20,000 characters; an existing skill with a description over 300 may not grow it. Counted in characters, folded descriptions included.
- File size cap 30KB → 64KB (a 20,000-character Korean body is about 60KB).
- `skill-distiller` skill and `distill_skill` procedure: writing nothing is the default; new skills only for bars (a)(b)(c); one-sentence descriptions.
- `distill_skill` returns `neighbours` (existing skills matching the recent conversation), `library` (count / cap) and `caps`.
- The system advisory no longer points to `/curate-skills` (not an opencode command); it points to `curator_status`.
- Debug log is written only with `SIS_DEBUG=1`.
- Source split: `core.ts` (pure logic) and `similarity.ts`; `index.ts` exports only the plugin.

### Added
- Similarity gate: a new skill with the provenance marker whose name (Jaccard ≥0.5) or description (≥0.4) is too close to an existing skill is refused and kept in `self-improve/candidates/`; library cap `SIS_MAX_LEARNED_SKILLS` (100).
- `apply_patch` is covered: targets come from the `*** Add/Update/Delete File` and `*** Move to` headers, so backup and validation now run for it.
- `curator_status` lists stale (30 d) and archive (45 d; 60/90 if used 3+ times) candidates; user-authored, pinned and bundled skills excluded. Archiving is an agent move to `self-improve/archive/` after user confirmation.
- Tests (`npm test`) and a `typecheck` script.

### Fixed
- Rollback of an invalid NEW SKILL.md restored an older backup of the same name into the skills folder, resurrecting a deleted skill. It now moves the new file to `candidates/` (nothing is deleted, no backup is restored).
- Skills moved to the archive were recorded as "(deleted)" and stayed archived when they came back; now recorded as archived without the mark and set active again when present.
- Editing a SKILL.md was counted as a view, so the distiller's own edits looked like use. Only `read` counts; the distiller's patches are not activity; idle takes the most recent timestamp instead of the first non-null one.
- Hook errors: only intentional blocks reach the agent; internal errors are swallowed as before.

### Upgrade notes
- Copy `skills/` again into `~/.config/opencode/skills/`.
- opencode loads only top-level files in `plugins/`; use a shim file (see README). The old README claim that cloning into `plugins/` is enough was wrong.
- Existing state files keep working; new fields are optional and unknown fields are preserved.
- Limit: the similarity gate sees English/digit tokens only, so Korean descriptions are compared by name overlap only.
