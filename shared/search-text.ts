/**
 * Strips non-rendered Markdown / inline-UI syntax (link hrefs, image URLs, HTML comments,
 * reference link definitions, and `url`/`src`/`href`/`Load(...)` properties inside ```ui blocks)
 * while preserving fenced and inline code verbatim so search match counts and per-message
 * occurrence indices align 1-to-1 with text actually rendered on screen.
 */

function findClosingBracket(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "`") {
      // Skip inline code span inside link label.
      let ticks = 1;
      while (src[i + ticks] === "`") ticks += 1;
      const close = src.indexOf("`".repeat(ticks), i + ticks);
      if (close !== -1) {
        i = close + ticks - 1;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    } else if (ch === "\n" && src[i + 1] === "\n") {
      return -1;
    }
  }
  return -1;
}

function findClosingParen(src: string, openIdx: number): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    } else if (ch === "\n") {
      return -1;
    }
  }
  return -1;
}

function stripMarkdownLinksOutsideCode(input: string): string {
  let out = "";
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i]!;

    // Preserve fenced code blocks (``` or ~~~) at start of line verbatim.
    if (
      (ch === "`" || ch === "~") &&
      (i === 0 || input[i - 1] === "\n") &&
      input[i + 1] === ch &&
      input[i + 2] === ch
    ) {
      let fenceLen = 3;
      while (input[i + fenceLen] === ch) fenceLen += 1;
      const fence = ch.repeat(fenceLen);
      const nl = input.indexOf("\n", i + fenceLen);
      if (nl !== -1) {
        const closeRe = new RegExp(`\\n[ \\t]{0,3}${ch === "`" ? "`" : "~"}{${fenceLen},}[ \\t]*(?=\\n|$)`);
        const rest = input.slice(nl);
        const closeMatch = closeRe.exec(rest);
        if (closeMatch) {
          const endIdx = nl + closeMatch.index + closeMatch[0].length;
          out += input.slice(i, endIdx);
          i = endIdx;
          continue;
        }
      }
      out += fence;
      i += fenceLen;
      continue;
    }

    // Preserve inline code spans (`...`) verbatim.
    if (ch === "`") {
      let ticks = 1;
      while (input[i + ticks] === "`") ticks += 1;
      const close = input.indexOf("`".repeat(ticks), i + ticks);
      if (close !== -1) {
        const endIdx = close + ticks;
        out += input.slice(i, endIdx);
        i = endIdx;
        continue;
      }
      out += "`".repeat(ticks);
      i += ticks;
      continue;
    }

    // Markdown image `![alt](dest)` or link `[label](dest)` -> keep only visible alt/label.
    if ((ch === "!" && input[i + 1] === "[") || ch === "[") {
      const isImage = ch === "!";
      const bracketStart = isImage ? i + 1 : i;
      const bracketEnd = findClosingBracket(input, bracketStart);
      if (bracketEnd !== -1 && input[bracketEnd + 1] === "(") {
        const parenEnd = findClosingParen(input, bracketEnd + 1);
        if (parenEnd !== -1) {
          const label = input.slice(bracketStart + 1, bracketEnd);
          // Recursively strip nested image/link inside label (e.g. [![alt](img)](url)).
          out += stripMarkdownLinksOutsideCode(label);
          i = parenEnd + 1;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function extractVisibleSearchText(raw: string): string {
  if (!raw) return "";

  // 1. Clean Paseo inline UI / app fenced blocks: strip non-rendered url/src/href/Load paths.
  let text = raw.replace(
    /(^|\n)[ \t]{0,3}```(ui|app)[^\n]*\n([\s\S]*?)\n[ \t]{0,3}```[ \t]*(?=\n|$)/gi,
    (_full, lead: string, lang: string, body: string) => {
      if (lang.toLowerCase() === "app") {
        return `${lead} `;
      }
      const cleanedBody = body
        .replace(/\b(?:url|src|href)\s*:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi, " ")
        .replace(/\bLoad\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)/g, " ");
      return `${lead}${cleanedBody}`;
    },
  );

  // 2. Remove HTML comments.
  text = text.replace(/<!--[\s\S]*?-->/g, " ");

  // 3. Remove Markdown link/image destinations outside code blocks/spans.
  text = stripMarkdownLinksOutsideCode(text);

  // 4. Remove reference-style link definitions (`[id]: https://...`).
  text = text.replace(/^[ \t]{0,3}\[[^\]]+\]:[ \t]+\S+.*$/gm, " ");

  return text;
}

/**
 * Splits a Markdown document into standalone top-level blocks at blank lines outside fenced
 * code blocks, math blocks, and pipe tables so mobile native search can style and scroll to
 * individual paragraphs/sections inside long assistant messages without breaking formatting.
 */
export function splitSafeMarkdownBlocks(markdown: string): string[] {
  if (!markdown || !markdown.includes("\n")) return [markdown];
  const lines = markdown.split("\n");
  const blocks: string[] = [];
  let buf: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let inMathBlock = false;

  const flush = () => {
    while (buf.length > 0 && buf[0]!.trim() === "") buf.shift();
    while (buf.length > 0 && buf[buf.length - 1]!.trim() === "") buf.pop();
    if (buf.length > 0) {
      blocks.push(buf.join("\n"));
      buf = [];
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (fenceChar) {
      buf.push(line);
      if (
        trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
        trimmed.replace(new RegExp(`^${fenceChar}+`), "").trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceOpen = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceOpen) {
      fenceChar = fenceOpen[1]![0]!;
      fenceLen = fenceOpen[1]!.length;
      buf.push(line);
      continue;
    }

    if (trimmed === "$$") {
      inMathBlock = !inMathBlock;
      buf.push(line);
      continue;
    }
    if (inMathBlock) {
      buf.push(line);
      continue;
    }

    if (trimmed === "") {
      const prevNonEmpty = buf.length > 0 ? buf[buf.length - 1]!.trim() : "";
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") nextIdx += 1;
      const nextNonEmpty = nextIdx < lines.length ? lines[nextIdx]!.trim() : "";
      const nextRaw = nextIdx < lines.length ? lines[nextIdx]! : "";
      const isTableSplit = prevNonEmpty.startsWith("|") && nextNonEmpty.startsWith("|");
      const isIndentedContinuation = /^(?: {2,}|\t)/.test(nextRaw);
      const isQuoteContinuation = prevNonEmpty.startsWith(">") && nextNonEmpty.startsWith(">");
      if (!isTableSplit && !isIndentedContinuation && !isQuoteContinuation && buf.length > 0) {
        flush();
        i = nextIdx - 1;
        continue;
      }
    }

    buf.push(line);
  }
  flush();

  return blocks.length > 0 ? blocks : [markdown];
}

function normalizeSnippetWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/**
 * Picks which rendered occurrence inside a message corresponds to `(occurrenceInMessage, snippet)`.
 * Uses exact index when counts align, snippet-word overlap when they differ, and proportional
 * mapping as a final tiebreaker.
 */
export function pickBestSnippetOccurrenceIndex(
  hits: ReadonlyArray<{ readonly snippet: string }>,
  occurrenceInMessage: number,
  targetSnippet?: string,
  expectedCountInMessage?: number,
): number {
  const n = hits.length;
  if (n <= 1) return 0;

  if (
    expectedCountInMessage === n &&
    occurrenceInMessage >= 0 &&
    occurrenceInMessage < n
  ) {
    return occurrenceInMessage;
  }

  if (targetSnippet && targetSnippet.trim().length >= 4) {
    const wantWords = normalizeSnippetWords(targetSnippet);
    if (wantWords.length > 0) {
      let bestIdx = -1;
      let bestScore = 0;
      let tied = false;
      for (let i = 0; i < n; i += 1) {
        const domWords = new Set(normalizeSnippetWords(hits[i]!.snippet));
        let score = 0;
        for (const w of wantWords) {
          if (domWords.has(w)) score += w.length;
        }
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
          tied = false;
        } else if (score === bestScore && score > 0) {
          tied = true;
        }
      }
      if (bestIdx >= 0 && bestScore > 0 && !tied) {
        return bestIdx;
      }
    }
  }

  if (occurrenceInMessage <= 0) return 0;
  if (expectedCountInMessage && expectedCountInMessage > 1) {
    const ratio = Math.min(1, Math.max(0, occurrenceInMessage / (expectedCountInMessage - 1)));
    return Math.min(n - 1, Math.max(0, Math.round(ratio * (n - 1))));
  }
  return occurrenceInMessage < n ? occurrenceInMessage : n - 1;
}
