import {
  ORG_POLICY_LIMIT_PREFIXES,
  USAGE_LIMIT_ERROR_PREFIXES,
} from "@anthropic-ai/claude-agent-sdk";

// The SDK publishes four prefix tables and reads none of them itself, so choosing the two
// that mean "this turn failed" is the consumer's job. These two carry terminal text
// ("You've hit your monthly spend limit…"). The other two carry progress notices ("You've
// used …% of your…"), and matching those here would report a notice as a failure.
const LIMIT_PREFIXES = [...USAGE_LIMIT_ERROR_PREFIXES, ...ORG_POLICY_LIMIT_PREFIXES];

/**
 * Trim an error down to the part worth reading on a phone.
 *
 * A usage-limit sentence arrives buried in a wrapped error — `Error: API Error: 429
 * {"type":"error",...,"message":"You've hit your monthly spend limit. Run /usage-credits
 * ..."}}`. Truncating that from the left shows only the wrapper, so find the sentence and
 * start there. Matched with `includes` because a thrown Error puts the wrapper first;
 * `startsWith` would only work for the rarer case of a bare limit string.
 */
export function describeError(error: unknown, max = 200): string {
  const raw = String(error);
  const hit = LIMIT_PREFIXES.find((p) => raw.includes(p));
  if (!hit) return raw.slice(0, max);

  // The sentence sits inside a JSON string, so the closing quote ends it — but only an
  // UNESCAPED one. A sentence that quotes a flag or command reaches us as \" and must not
  // be cut there. Counting backslashes in PAIRS is what makes that precise: a lone
  // `(?<!\\)"` also skips the real terminator after a literal backslash (`C:\\"`), which
  // then leaks the JSON envelope into the user's error message.
  const at = raw.indexOf(hit);
  const tail = raw.slice(at, at + max);
  const end = /(?<!\\)(?:\\\\)*"/.exec(tail);
  return end ? tail.slice(0, end.index + end[0].length - 1) : tail;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Telegram's own Markdown breaks on special characters, so the output is HTML instead.
 * Telegram HTML accepts only <b>, <i>, <code>, <pre> and <a href="">.
 */
export function convertMarkdownToHtml(text: string): string {
  // Store code blocks temporarily to avoid processing their contents
  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];

  // A tag line (```c++, ```c#) is dropped whole: `\w+` alone stopped at the first non-word
  // character and leaked "++" into the code. Every other fence keeps the old `\w+` rule.
  text = text.replace(/```(?:[^\s`]+[ \t]*\r?\n|(?:\w+)?\n?)([\s\S]*?)```/g, (_, code) => {
    codeBlocks.push(code);
    return `\x00CODEBLOCK${codeBlocks.length - 1}\x00`;
  });

  text = text.replace(/`([^`]+)`/g, (_, code) => {
    inlineCodes.push(code);
    return `\x00INLINECODE${inlineCodes.length - 1}\x00`;
  });

  text = escapeHtml(text);

  // Before the bold passes, which would turn a `***` rule into <b>*</b>.
  text = text.replace(/^[-*]{3,}$/gm, "");
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>\n");
  text = text.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

  // A single * is bold in this dialect. Order is load-bearing here in a way it is not
  // below: `(.+?)` spans the inner delimiters, so on `**x**` the lookarounds alone give
  // <b>*x*</b> — the ** pass above has to run first.
  text = text.replace(/(?<!\*)\*(.+?)\*(?!\*)/g, "<b>$1</b>");

  // Each underscore pass needs a non-word character or a string edge on both sides, so
  // snake_case outside backticks stays literal. `_` is a word character, so that check stops
  // `_x_` matching inside `__x__`. The same check rejects `___x___` in the bold and italic
  // passes, so it gets its own pass. The passes reject emphasis across a newline, so they
  // never pair two unrelated underscores on different lines.
  text = text.replace(/(^|[^\w])___([^_\n]+?)___(?=[^\w]|$)/g, "$1<b><i>$2</i></b>");
  text = text.replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, "$1<b>$2</b>");
  text = text.replace(/(^|[^\w])_([^_\n]+?)_(?=[^\w]|$)/g, "$1<i>$2</i>");

  text = convertBlockquotes(text);
  text = text.replace(/^[-*] /gm, "• ");
  // A URL may hold one level of balanced parentheses (Wikipedia's `Rust_(programming_language)`);
  // `[^)]+` alone cut it at the first `)` and left that `)` dangling after the link. A URL
  // with a space or an unclosed `(` falls back to that old rule, so it links exactly as before.
  // The one exception: a URL, with or without bracket groups, and then a quoted title. The old
  // rule cut that at a group's `)` or kept the title in the href, so it gets the whole URL and
  // the title is dropped (Telegram's <a> has none). Quotes are already `&quot;` here. A URL or title holding a tag from the
  // bold or italic passes keeps the old rule: dropping the title, or moving a tag into the
  // href, would leave its partner tag alone.
  text = text.replace(
    /\[([^\]]+)\]\((?:((?:\([^()\s]*\)|[^()\s])+)|((?:\([^()\s<]*\)|[^()\s<])+)[ \t]+(?:&quot;(?:(?!&quot;)[^\n<])*&quot;|'[^'\n<]*')[ \t]*|([^)]+))\)/g,
    '<a href="$2$3$4">$1</a>',
  );

  // Restore code blocks. Use a replacement FUNCTION, not a string — a string
  // replacement interprets `$$`/`$&`/`` $` ``/`$'` in the code as special patterns
  // (e.g. code `$&` would re-insert the placeholder), corrupting the output.
  for (let i = 0; i < codeBlocks.length; i++) {
    const escapedCode = escapeHtml(codeBlocks[i]!);
    text = text.replace(`\x00CODEBLOCK${i}\x00`, () => `<pre>${escapedCode}</pre>`);
  }

  // Restore inline code (same `$`-in-replacement hazard — use a function).
  for (let i = 0; i < inlineCodes.length; i++) {
    const escapedCode = escapeHtml(inlineCodes[i]!);
    text = text.replace(`\x00INLINECODE${i}\x00`, () => `<code>${escapedCode}</code>`);
  }

  text = text.replace(/\n{3,}/g, "\n\n");

  return text;
}

function convertBlockquotes(text: string): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let inBlockquote = false;
  const blockquoteLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("&gt; ") || line === "&gt;") {
      if (line === "&gt;") {
        blockquoteLines.push("");
      } else {
        // Remove '&gt; ' and strip # from hashtags (Telegram mobile bug workaround)
        const content = line.slice(5).replace(/#/g, "");
        blockquoteLines.push(content);
      }
      inBlockquote = true;
    } else {
      if (inBlockquote) {
        result.push("<blockquote>" + blockquoteLines.join("\n") + "</blockquote>");
        blockquoteLines.length = 0;
        inBlockquote = false;
      }
      result.push(line);
    }
  }

  if (inBlockquote) {
    result.push("<blockquote>" + blockquoteLines.join("\n") + "</blockquote>");
  }

  return result.join("\n");
}

// ============== Tool Status Formatting ==============

function shortenPath(path: string): string {
  if (!path) return "file";
  const parts = path.split("/");
  if (parts.length >= 2) {
    return parts.slice(-2).join("/");
  }
  return parts[parts.length - 1] || path;
}

function truncate(text: string, maxLen = 60): string {
  if (!text) return "";
  // A newline would break the single-line tool-status message.
  const cleaned = text.replace(/\n/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  // Half an emoji is not valid text, so step back and drop the whole character instead.
  let cut = maxLen;
  const last = cleaned.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return cleaned.slice(0, cut) + "...";
}

function code(text: string): string {
  return `<code>${escapeHtml(text)}</code>`;
}

// Reading one of these reports "👀 Viewing" and no path — the image itself follows.
// `$` here is end-of-input: JS does not exempt a trailing newline the way Python does,
// so this stays equivalent to the endsWith list it replaced. Never add the `m` flag.
const IMAGE_EXTENSIONS = /\.(jpe?g|png|gif|webp|bmp|svg|ico)$/i;

export function formatToolStatus(toolName: string, toolInput: Record<string, unknown>): string {
  const emojiMap: Record<string, string> = {
    Read: "📖",
    Write: "📝",
    Edit: "✏️",
    Bash: "▶️",
    Glob: "🔍",
    Grep: "🔎",
    WebSearch: "🔍",
    WebFetch: "🌐",
    Task: "🎯",
    mcp__: "🔧",
  };

  // Substring match, so the "mcp__" key catches every MCP tool. Insertion order
  // decides ties — "mcp__" sits last so a named tool wins over the generic icon.
  let emoji = "🔧";
  for (const [key, val] of Object.entries(emojiMap)) {
    if (toolName.includes(key)) {
      emoji = val;
      break;
    }
  }

  if (toolName === "Read") {
    const filePath = String(toolInput.file_path || "file");
    const shortPath = shortenPath(filePath);
    if (IMAGE_EXTENSIONS.test(filePath)) {
      return "👀 Viewing";
    }
    return `${emoji} Reading ${code(shortPath)}`;
  }

  if (toolName === "Write") {
    const filePath = String(toolInput.file_path || "file");
    return `${emoji} Writing ${code(shortenPath(filePath))}`;
  }

  if (toolName === "Edit") {
    const filePath = String(toolInput.file_path || "file");
    return `${emoji} Editing ${code(shortenPath(filePath))}`;
  }

  if (toolName === "Bash") {
    const cmd = String(toolInput.command || "");
    const desc = String(toolInput.description || "");
    if (desc) {
      return `${emoji} ${escapeHtml(desc)}`;
    }
    return `${emoji} ${code(truncate(cmd, 50))}`;
  }

  if (toolName === "Grep") {
    const pattern = String(toolInput.pattern || "");
    const path = String(toolInput.path || "");
    if (path) {
      return `${emoji} Searching ${code(truncate(pattern, 30))} in ${code(shortenPath(path))}`;
    }
    return `${emoji} Searching ${code(truncate(pattern, 40))}`;
  }

  if (toolName === "Glob") {
    const pattern = String(toolInput.pattern || "");
    return `${emoji} Finding ${code(truncate(pattern, 50))}`;
  }

  if (toolName === "WebSearch") {
    const query = String(toolInput.query || "");
    return `${emoji} Searching: ${escapeHtml(truncate(query, 50))}`;
  }

  if (toolName === "WebFetch") {
    const url = String(toolInput.url || "");
    return `${emoji} Fetching ${code(truncate(url, 50))}`;
  }

  if (toolName === "Task") {
    const desc = String(toolInput.description || "");
    if (desc) {
      return `${emoji} Agent: ${escapeHtml(desc)}`;
    }
    return `${emoji} Running agent...`;
  }

  if (toolName === "Skill") {
    const skillName = String(toolInput.skill || "");
    if (skillName) {
      return `💭 Using skill: ${escapeHtml(skillName)}`;
    }
    return `💭 Using skill...`;
  }

  if (toolName.startsWith("mcp__")) {
    const parts = toolName.split("__");
    if (parts.length >= 3) {
      const server = parts[1]!;
      let action = parts[2]!;
      // mcp__exa__exa_search would otherwise render as "exa exa search".
      if (action.startsWith(`${server}_`)) {
        action = action.slice(server.length + 1);
      }
      action = action.replace(/_/g, " ");

      const summary =
        toolInput.title ||
        toolInput.query ||
        toolInput.content ||
        toolInput.text ||
        toolInput.id ||
        "";

      if (summary) {
        return `🔧 ${server} ${action}: ${escapeHtml(truncate(String(summary), 40))}`;
      }
      return `🔧 ${server}: ${action}`;
    }
    return `🔧 ${escapeHtml(toolName)}`;
  }

  return `${emoji} ${escapeHtml(toolName)}`;
}
