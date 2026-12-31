import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractVisibleSearchText,
  pickBestSnippetOccurrenceIndex,
  splitSafeMarkdownBlocks,
} from "../shared/search-text.ts";

function countMatches(text: string, needle: string): number {
  const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return [...text.matchAll(re)].length;
}

describe("extractVisibleSearchText", () => {
  it("strips hidden Markdown file:// and https:// link destinations and UI-block url properties", () => {
    const sample = [
      "All 6 issues across Antigravitly, Forkly, Sidebarly, and Syncly are fixed.",
      "",
      "```ui",
      'Card("Releases", [',
      '  Table(["Plugin"], [["Antigravitly"]]),',
      '  Acceptance([{ name: "Antigravitly Usage modal" }], ["Mac"]),',
      "  Sources([",
      '    { url: "https://github.com/iolmoapp/antigravitly/releases/tag/v1.0.22", title: "Antigravitly v1.0.22", note: "getpaseo/plugins#8383" },',
      '    { url: "https://github.com/getpaseo/plugins/issues/8383", title: "getpaseo/plugins #8383 — Antigravitly v1.0.22" }',
      "  ])",
      "])",
      "```",
      "",
      "Key edited files:",
      "- Antigravitly: [host-usage-patch.ts](file:///Users/olmopallaroni/paseo-plugins/antigravitly/client/host-usage-patch.ts), [host-usage.ts](file:///Users/olmopallaroni/paseo-plugins/antigravitly/shared/host-usage.ts), [index.server.ts](file:///Users/olmopallaroni/paseo-plugins/antigravitly/index.server.ts)",
      "",
      "Next: tap Update on Antigravitly, Forkly, Sidebarly, and Syncly.",
    ].join("\n");

    // Raw text has 11 occurrences (4 hidden inside URLs), while visible screen has exactly 7.
    assert.equal(countMatches(sample, "antigravitly"), 11);
    const visible = extractVisibleSearchText(sample);
    assert.equal(countMatches(visible, "antigravitly"), 7);
    assert.ok(visible.includes("host-usage-patch.ts"));
    assert.ok(!visible.includes("file:///Users/olmopallaroni/paseo-plugins/antigravitly"));
    assert.ok(!visible.includes("https://github.com/iolmoapp/antigravitly"));
  });

  it("preserves fenced code blocks, inline code, bare URLs, and handles balanced parentheses in links", () => {
    const sample = [
      "Visit https://github.com/iolmoapp/antigravitly directly.",
      "See [Wiki](https://en.wikipedia.org/wiki/Antigravitly_(plugin)) and ![Logo](https://example.com/antigravitly.png).",
      "Inline code `[keep](https://antigravitly.example)` stays.",
      "```ts",
      'const link = "[code](https://antigravitly.dev)";',
      "```",
      "[ref]: https://antigravitly.ref.example",
    ].join("\n");

    const visible = extractVisibleSearchText(sample);
    // Kept: bare URL (1) + inline code (1) + fenced code (1) = 3. Stripped: Wiki URL, image URL, ref def.
    assert.equal(countMatches(visible, "antigravitly"), 3);
    assert.ok(visible.includes("Wiki"));
    assert.ok(visible.includes("Logo"));
  });

  it("splits multi-paragraph Markdown safely without breaking fenced code blocks", () => {
    const md = [
      "Key edited files:",
      "- Antigravitly: host-usage-patch.ts",
      "- Forkly: native.ts",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Next: tap Update on Antigravitly.",
    ].join("\n");

    const blocks = splitSafeMarkdownBlocks(md);
    assert.equal(blocks.length, 3);
    assert.ok(blocks[0]!.includes("Key edited files:"));
    assert.ok(blocks[1]!.startsWith("```ts") && blocks[1]!.endsWith("```"));
    assert.ok(blocks[2]!.includes("Next: tap Update on Antigravitly."));
  });

  it("picks the exact occurrence via snippet overlap when server and rendered counts diverge", () => {
    const hits = [
      { snippet: "Key edited files: - Antigravitly: host-usage-patch.ts" },
      { snippet: "Next: tap Update on Antigravitly, Forkly" },
    ];
    assert.equal(
      pickBestSnippetOccurrenceIndex(hits, 6, "Key edited files: - Antigravitly: host-usage", 11),
      0,
    );
    assert.equal(
      pickBestSnippetOccurrenceIndex(hits, 10, "tap Update on Antigravitly, Forkly", 11),
      1,
    );
  });
});
