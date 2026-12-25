import { test } from "node:test";
import assert from "node:assert/strict";
import {
  duplicateOf,
  factsFromText,
  frontmatterDescription,
  jaccard,
  relevantToText,
  tokenize,
} from "../similarity.ts";
import type { SkillFacts } from "../similarity.ts";

const PROV = (name: string, description: string, body = "x") =>
  `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  provenance: self-improving-skills\n---\n${body}\n`;

function facts(name: string, description: string, useCount = 0): SkillFacts {
  return factsFromText(name, PROV(name, description), true, useCount);
}

test("hyphen and stem variants collapse to one token", () => {
  assert.deepEqual(tokenize("live-ui-probe"), tokenize("live ui probing"));
  assert.deepEqual(tokenize("live-ui-probe"), tokenize("Live UI probes"));
  assert.deepEqual(tokenize("migration-version-ordering"), tokenize("versioned-migration-ordering"));
});

test("stopwords do not make two unrelated skills look alike", () => {
  const a = tokenize("Use this when you need to rotate a credential");
  const b = tokenize("Use this when you need to resize a window");
  assert.ok(jaccard(a, b) < 0.4);
  assert.equal(a.has("use"), false);
  assert.equal(a.has("when"), false);
  assert.equal(a.has("this"), false);
});

test("a near-duplicate name is reported with the skill it duplicates", () => {
  const inventory = [
    facts("verify-the-fix-actually-ran", "Prove the fix ran"),
    facts("zsh-argument-splitting", "zsh word splitting"),
  ];
  const hit = duplicateOf("verify-the-fix-ran", "Prove the fix ran", inventory);
  assert.ok(hit !== null);
  assert.equal(hit.name, "verify-the-fix-actually-ran");
  assert.ok(hit.score >= 0.5);
  assert.equal(hit.reason, "name");
});

test("a description match counts when names differ", () => {
  const inventory = [
    facts(
      "absent-element-diagnosis",
      "Use this when UI automation reports a row or value missing and you are about to treat that absence as a real state",
    ),
  ];
  const hit = duplicateOf(
    "missing-cell-handling",
    "Use this when automation reports a cell or value missing and you are about to treat the absence as real state",
    inventory,
  );
  assert.ok(hit !== null);
  assert.equal(hit.reason, "description");
});

test("a skill is never its own duplicate", () => {
  const inventory = [facts("only-skill", "Use this when the only skill applies")];
  assert.equal(duplicateOf("only-skill", "Use this when the only skill applies", inventory), null);
  assert.equal(
    duplicateOf("only-skill-two", "Use this when the only skill applies", inventory, {
      exclude: ["only-skill"],
    }),
    null,
  );
});

test("transcript relevance uses containment, not jaccard", () => {
  const inventory = [
    facts("captcha-retry-budget", "Use this when a captcha keeps failing and retries are counted"),
    facts("window-resize", "Use this when the window is too narrow"),
  ];
  // A transcript far larger than any description: jaccard would be ~0 for both,
  // containment still ranks the skill whose words the transcript mentions.
  const transcript =
    "captcha failing retries counted budget " +
    Array.from({ length: 40_000 }, (_, i) => `word${i}`).join(" ");
  const ranked = relevantToText(transcript, inventory, 5);
  assert.equal(ranked[0].name, "captcha-retry-budget");
  const skillTokens = new Set([...inventory[0].nameTokens, ...inventory[0].descTokens]);
  assert.ok(jaccard(tokenize(transcript), skillTokens) < 0.01);
});

test("a folded `>-` description is joined into one line", () => {
  const text =
    "---\nname: fold-test\ndescription: >-\n  Use this when the first part\n  continues here\n" +
    "metadata:\n  provenance: self-improving-skills\n---\nbody\n";
  assert.equal(frontmatterDescription(text), "Use this when the first part continues here");
});

test("uniformly indented keys retain their description, not nested metadata", () => {
  assert.equal(frontmatterDescription("---\n  name: sample\n  metadata:\n    description: nested\n  description: true value\n---\n"), "true value");
});

test("a literal `|` description keeps its line breaks", () => {
  const text =
    "---\nname: literal-test\ndescription: |\n  first line\n  second line\n" +
    "metadata:\n  provenance: self-improving-skills\n---\nbody\n";
  assert.equal(frontmatterDescription(text), "first line\nsecond line");
});
