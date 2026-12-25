// Port of UniM0cha/claude-self-improving-skills scripts/skill_similarity.py (MIT), lines 1–254 only.

export const STOPWORDS: ReadonlySet<string> = new Set(
  `
a an and are as at be been before after by for from in into is it its not of
on or over the this that these those to under until use used using via vs when
whenever where which while with within without you your yours we our also any
all some each every than then thus so such if else than about above across
against along around because between both but can could do does did done down
during either few has have having how may might more most much must need needs
no nor now off once only other out own same should still through too up very
was were what who whom why will would yet
`.trim().split(/\s+/),
);

const MIN_TOKEN_LEN = 2;
const SPLIT_RE = /[^a-z0-9]+/;
const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---/;

/** Fold inflections into one token. Crude on purpose: `probe`/`probing`/
 * `probes` -> `prob`, `migration`/`migrate` -> `migrat`, `verify`/`verifies`
 * -> `verifi`. Wrong roots are fine as long as they are wrong consistently. */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith("ations") && w.length > 7) {
    w = w.slice(0, -6) + "at";
  } else if (w.endsWith("ation") && w.length > 6) {
    w = w.slice(0, -5) + "at";
  } else if (w.endsWith("ies") && w.length > 4) {
    w = w.slice(0, -3) + "i";
  } else {
    for (const suffix of ["ing", "ed", "es", "s"]) {
      if (w.endsWith(suffix) && w.length - suffix.length >= 3) {
        w = w.slice(0, -suffix.length);
        break;
      }
    }
  }
  if (w.endsWith("e") && w.length > 3) w = w.slice(0, -1);
  if (w.endsWith("y") && w.length > 3) w = w.slice(0, -1) + "i";
  return w;
}

/** Identity tokens of a name or description: split, drop stopwords and
 * one-character fragments, stem, drop what the stemmer emptied. */
export function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of (text || "").toLowerCase().split(SPLIT_RE)) {
    if (raw.length < MIN_TOKEN_LEN || STOPWORDS.has(raw)) continue;
    const token = stem(raw);
    if (token.length >= MIN_TOKEN_LEN && !STOPWORDS.has(token)) out.add(token);
  }
  return out;
}

export function jaccard(a: Iterable<string>, b: Iterable<string>): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** Share of `small` that appears in `large`. Asymmetric on purpose. */
export function containment(small: Iterable<string>, large: Iterable<string>): number {
  const ss = new Set(small);
  const sl = new Set(large);
  if (ss.size === 0) return 0;
  let hit = 0;
  for (const x of ss) if (sl.has(x)) hit++;
  return hit / ss.size;
}

function frontmatter(text: string): string {
  const m = FRONTMATTER_RE.exec((text || "").replace(/^\uFEFF/, ""));
  if (!m) return "";
  const indent = /^[ \t]*(?=[\w-]+[ \t]*:)/m.exec(m[1])?.[0] ?? "";
  return indent ? m[1].split("\n").map(line => line.startsWith(indent) ? line.slice(indent.length) : line).join("\n") : m[1];
}

/** The `description` scalar of a SKILL.md, folded to one line for `>`/`>-`
 * blocks and kept line by line for `|`/`|-` blocks. Quotes on a one-line value
 * are stripped. */
export function frontmatterDescription(text: string): string {
  const lines = frontmatter(text).split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^description\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let value = m[1].trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-" || value === "") {
      const block: string[] = [];
      for (const cont of lines.slice(i + 1)) {
        if (cont && !/^\s/.test(cont)) break;
        block.push(cont.trim());
      }
      const parts = block.filter((part) => part !== "");
      value = value.startsWith("|") ? parts.join("\n") : parts.join(" ");
    }
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return "";
}

export interface SkillFacts {
  name: string;
  description: string;
  provenance: boolean;
  pinned?: boolean;
  useCount?: number;
  nameTokens: Set<string>;
  descTokens: Set<string>;
}

export function factsFromText(
  name: string,
  text: string,
  provenance: boolean,
  useCount = 0,
  pinned = false,
): SkillFacts {
  const description = frontmatterDescription(text);
  return {
    name,
    description,
    provenance,
    pinned,
    useCount,
    nameTokens: tokenize(name),
    descTokens: tokenize(description),
  };
}

type Probe = Pick<SkillFacts, "nameTokens" | "descTokens">;
type Hit = { score: number; reason: "name" | "description" };

function similar(a: Probe, b: Probe, nameThreshold: number, descThreshold: number): Hit | null {
  const jn = jaccard(a.nameTokens, b.nameTokens);
  if (jn >= nameThreshold) return { score: jn, reason: "name" };
  const jd = jaccard(a.descTokens, b.descTokens);
  if (jd >= descThreshold) return { score: jd, reason: "description" };
  return null;
}

/** The existing skill a (name, description) pair duplicates, if any. The
 * skill itself is never its own duplicate; `exclude` removes further names. */
export function duplicateOf(
  name: string,
  description: string,
  inventory: SkillFacts[],
  opts: { exclude?: Iterable<string>; nameThreshold?: number; descThreshold?: number } = {},
): { name: string; score: number; reason: "name" | "description" } | null {
  const nameThreshold = opts.nameThreshold ?? 0.5;
  const descThreshold = opts.descThreshold ?? 0.4;
  const probe: Probe = { nameTokens: tokenize(name), descTokens: tokenize(description) };
  const skip = new Set<string>([name, ...(opts.exclude ?? [])]);
  let best: { name: string; score: number; reason: "name" | "description" } | null = null;
  for (const other of inventory) {
    if (skip.has(other.name)) continue;
    const hit = similar(probe, other, nameThreshold, descThreshold);
    // Same comparison as the original: raw score against the already-rounded best score.
    if (hit && (best === null || hit.score > best.score)) {
      best = { name: other.name, score: Math.round(hit.score * 100) / 100, reason: hit.reason };
    }
  }
  return best;
}

/** The skills a transcript talks about most, by containment of each skill's
 * tokens in the transcript. Ties break toward the skill that has been used,
 * then by name. */
export function relevantToText(text: string, inventory: SkillFacts[], limit = 15): SkillFacts[] {
  const mentioned = tokenize(text);
  const scored: { score: number; uses: number; facts: SkillFacts }[] = [];
  for (const facts of inventory) {
    const tokens = new Set([...facts.nameTokens, ...facts.descTokens]);
    const score = containment(tokens, mentioned);
    if (score > 0) scored.push({ score, uses: facts.useCount ?? 0, facts });
  }
  scored.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    if (y.uses !== x.uses) return y.uses - x.uses;
    return x.facts.name < y.facts.name ? -1 : x.facts.name > y.facts.name ? 1 : 0;
  });
  return scored.slice(0, Math.max(0, Math.trunc(limit))).map((item) => item.facts);
}

export function learnedCount(inventory: SkillFacts[]): number {
  return inventory.filter((f) => f.provenance).length;
}
