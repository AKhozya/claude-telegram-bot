import { describe, test, expect } from "bun:test";
import { convertMarkdownToHtml, describeError, escapeHtml, formatToolStatus } from "./formatting";

// #5 audit: code was restored via `text.replace(placeholder, "<pre>"+code+"</pre>")`.
// A STRING replacement interprets `$$`/`$&`/`` $` ``/`$'` in the code as special
// patterns — `$&` would re-inject the placeholder match — corrupting the output.
// The fix passes a replacement FUNCTION, which is not subject to `$` interpretation.

// The `**` pass must run before the single-`*` pass: the single-`*` regex uses `(.+?)`,
// which spans the inner delimiters, so on its own it turns `**x**` into <b>*x*</b>. The
// `_` pair does not have this coupling — `[^_]+` cannot span them. Nothing else covers
// the ordering, and a reorder is silent: the output stays well-formed HTML.
test("** stays bold and does not leak literal asterisks (pass ordering)", () => {
  expect(convertMarkdownToHtml("**x**")).toContain("<b>x</b>");
  expect(convertMarkdownToHtml("**x**")).not.toContain("<b>*x*</b>");
  expect(convertMarkdownToHtml("*y*")).toContain("<b>y</b>");
  // The underscore pair, for contrast: order-independent by construction.
  expect(convertMarkdownToHtml("__z__")).toContain("<b>z</b>");
  expect(convertMarkdownToHtml("_w_")).toContain("<i>w</i>");
});

// If Claude emits `room_abcd_efgh` outside backticks, the converter must keep its underscores.
test("underscores inside a word are not emphasis", () => {
  expect(convertMarkdownToHtml("see room_abcd_efgh now")).toBe("see room_abcd_efgh now");
  expect(convertMarkdownToHtml("set my__var__name")).toBe("set my__var__name");
  expect(convertMarkdownToHtml("a ___big___ deal")).toBe("a <b><i>big</i></b> deal");
  expect(convertMarkdownToHtml("call _private_helper")).toBe("call _private_helper");
  expect(convertMarkdownToHtml("call __dunder__x")).toBe("call __dunder__x");
  expect(convertMarkdownToHtml("call ___dunder___x")).toBe("call ___dunder___x");
  expect(convertMarkdownToHtml("the foo_bar_ key")).toBe("the foo_bar_ key");
  expect(convertMarkdownToHtml("the foo__bar__ key")).toBe("the foo__bar__ key");
  expect(convertMarkdownToHtml("the foo___bar___ key")).toBe("the foo___bar___ key");
  expect(convertMarkdownToHtml("an _aside_, then")).toBe("an <i>aside</i>, then");
  expect(convertMarkdownToHtml("(__loud__)")).toBe("(<b>loud</b>)");
});

test("inline code containing $& survives verbatim (no pattern corruption)", () => {
  const out = convertMarkdownToHtml("run `echo $&` now");
  expect(out).toContain("<code>echo $&amp;</code>");
  expect(out).not.toContain("INLINECODE");
});

test("code block containing $$ and $` survives verbatim", () => {
  const out = convertMarkdownToHtml("```\ncost=$$ end=$`\n```");
  // A string replacement would turn $$ into $ and $` into the pre-match text.
  expect(out).toContain("cost=$$");
  expect(out).toContain("end=$`");
  expect(out).not.toContain("CODEBLOCK");
});

// A usage-limit sentence arrives wrapped in an API error envelope. Truncating from the
// left showed only the envelope, so /status and the phone reply were both unreadable.

test("a usage-limit error surfaces the sentence, not the API envelope", () => {
  const wrapped =
    'Error: API Error: 429 {"type":"error","error":{"type":"rate_limit_error",' +
    '"message":"You\'ve hit your monthly spend limit. Run /usage-credits to manage it."}}';
  const out = describeError(wrapped);
  expect(out).toBe("You've hit your monthly spend limit. Run /usage-credits to manage it.");
});

test("an org-policy limit is matched too — both tables can reach a catch", () => {
  const wrapped = 'Error: 403 {"message":"This service is disabled for your org"}';
  expect(describeError(wrapped)).toBe("This service is disabled for your org");
});

test("an ordinary error is left alone, truncated from the left as before", () => {
  const out = describeError(new Error("spawn claude ENOENT"), 12);
  expect(out).toBe("Error: spawn");
});

test("the max applies to the extracted sentence, not the whole envelope", () => {
  const wrapped = 'Error: API Error: 429 {"message":"You\'ve hit your monthly spend limit."}';
  expect(describeError(wrapped, 20)).toBe("You've hit your mont");
});

test("a quoted phrase inside the limit sentence does not cut it short", () => {
  const wrapped =
    'Error: 429 {"message":"You\'ve hit your monthly spend limit. Run \\"/usage-credits\\" to raise it."}';
  expect(describeError(wrapped)).toBe(
    'You\'ve hit your monthly spend limit. Run \\"/usage-credits\\" to raise it.',
  );
});

// A sentence ending in a LITERAL backslash reaches us as `\\` immediately before the
// real closing quote. Checking only the single preceding character reads that as an
// escaped quote, finds no terminator, and leaks the JSON envelope (`...C:\\"}}`).
test("a literal backslash before the closing quote does not swallow the envelope", () => {
  const wrapped = 'Error: 429 {"message":"You\'ve hit your monthly spend limit. Check C:\\\\"}}';
  expect(describeError(wrapped)).toBe("You've hit your monthly spend limit. Check C:\\\\");
});

// Reading an image is reported as "👀 Viewing" with no path, because the image itself is
// about to be sent. Every other Read reports the path. Pins the extension set so the
// list-vs-regex spelling cannot quietly change which files count as images.
describe("formatToolStatus image detection", () => {
  const viewing = (p: string) => formatToolStatus("Read", { file_path: p });

  test.each([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg", ".ico"])(
    "%s is an image",
    (ext) => {
      expect(viewing(`/tmp/shot${ext}`)).toBe("👀 Viewing");
    },
  );

  test("the match is case-insensitive", () => {
    expect(viewing("/tmp/SHOT.PNG")).toBe("👀 Viewing");
    expect(viewing("/tmp/shot.JpEg")).toBe("👀 Viewing");
  });

  test.each([
    ["/tmp/notes.md", "a non-image extension"],
    ["/tmp/shot.jpgx", "an extension that only starts the same way"],
    ["/tmp/jpg", "a bare name matching an extension without its dot"],
    ["/tmp/shot.png.txt", "an image extension that is not last"],
  ])("%s is not an image (%s)", (path) => {
    expect(viewing(path)).not.toBe("👀 Viewing");
    expect(viewing(path)).toContain("Reading");
  });

  // `$` in a JS regex does not match before a trailing newline the way it does in Python,
  // so a regex spelling stays equivalent to endsWith here. Pinned because a stray `m`
  // flag would break it silently.
  test("a trailing newline is not stripped before matching", () => {
    expect(viewing("/tmp/shot.png\n")).not.toBe("👀 Viewing");
  });
});

// escapeHtml feeds Telegram's HTML parse mode. `&` must be replaced first, or the
// `&` of each new entity would be escaped again (`<` -> `&amp;lt;`).
describe("escapeHtml", () => {
  test("escapes &, <, > and double quotes, each exactly once", () => {
    expect(escapeHtml(`a & b <i>"x"</i>`)).toBe("a &amp; b &lt;i&gt;&quot;x&quot;&lt;/i&gt;");
  });

  test("leaves plain text and single quotes unchanged", () => {
    expect(escapeHtml("it's fine")).toBe("it's fine");
    expect(escapeHtml("")).toBe("");
  });
});

// The `*` bold passes used to run before the horizontal-rule pass, so a `***` or `****`
// rule came out as a bold asterisk instead of a blank line.
test.each(["***", "****", "*****", "---"])("%s horizontal rule becomes a blank line", (rule) => {
  expect(convertMarkdownToHtml(`a\n${rule}\nb`)).toBe("a\n\nb");
});

test("only a whole line of 3+ dashes or asterisks is a rule", () => {
  expect(convertMarkdownToHtml("***bold italic***")).toContain("<b>bold italic</b>");
  expect(convertMarkdownToHtml("--- note")).toBe("--- note");
  expect(convertMarkdownToHtml("wait---")).toBe("wait---");
  for (const line of ["-", "*", "--", "**"]) {
    expect(convertMarkdownToHtml(`a\n${line}\nb`)).toBe(`a\n${line}\nb`);
  }
  expect(convertMarkdownToHtml("a\n-*-\nb")).toBe("a\n\nb");
  expect(convertMarkdownToHtml("a\n*--\nb")).toBe("a\n\nb");
});

test("a rule at the start or end of a message adds no extra blank line", () => {
  expect(convertMarkdownToHtml("***\nb")).toBe("\nb");
  expect(convertMarkdownToHtml("a\n***")).toBe("a\n");
});

// The fence's language tag was matched with `\w+`, which stops at the first non-word
// character, so the rest of the tag (`++` of c++, `#` of c#) leaked into the code.
test.each(["c++", "c#", "f#", "objective-c", "shell-session", "python3", "x86-64"])(
  "a ```%s fence drops the whole language tag",
  (lang) => {
    expect(convertMarkdownToHtml("```" + lang + "\nint x;\n```")).toBe("<pre>int x;\n</pre>");
  },
);

test("a code block without a language tag keeps its first line", () => {
  expect(convertMarkdownToHtml("```\n++i;\n```")).toBe("<pre>++i;\n</pre>");
});

test.each(["\r\n", "\n"])("a ```c++ fence with %j line endings drops the tag", (eol) => {
  expect(convertMarkdownToHtml("```c++" + eol + "int x;" + eol + "```")).toBe(
    "<pre>int x;" + eol + "</pre>",
  );
});

test("a fence tag followed by trailing spaces is still dropped", () => {
  expect(convertMarkdownToHtml("```c++  \nint x;\n```")).toBe("<pre>int x;\n</pre>");
});

test.each(["```c++\n\n\nint x;\n```", "```\n\n\nint x;\n```"])(
  "blank lines at the top of the code survive: %j",
  (md) => {
    expect(convertMarkdownToHtml(md)).toBe("<pre>\n\nint x;\n</pre>");
  },
);

// Only a tag line changed: every other fence renders exactly as before the fix.
test.each([
  ["```./run.sh --fast```", "<pre>./run.sh --fast</pre>"],
  ["```js x```", "<pre> x</pre>"],
  ["```python\n\nx\n```", "<pre>\nx\n</pre>"],
  ["```\r\nx\r\n```", "<pre>\r\nx\r\n</pre>"],
  ["Run ```ls```\nthen ```pwd```", "Run <pre></pre>\nthen <pre></pre>"],
  ["```python main.py\nx\n```", "<pre> main.py\nx\n</pre>"],
  ["```npm install\nnpm start\n```", "<pre> install\nnpm start\n</pre>"],
])("a fence that is not a tag line renders as before: %j", (md, html) => {
  expect(convertMarkdownToHtml(md)).toBe(html);
});

// `truncate` cut at a UTF-16 index, so a character above U+FFFF (an emoji) that straddled
// the limit lost its second half and the tool status ended in a broken character.
const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test.each(["😀", "\u{10000}", "𠀀", "𝐀", "\u{10FFFF}"])(
  "a tool status never cuts %s in half",
  (ch) => {
    // 49 ASCII units, then the pair at units 49-50: the 50-unit limit falls inside it.
    const out = formatToolStatus("Bash", { command: "a".repeat(49) + ch + "tail" });
    expect(out).toBe(`▶️ <code>${"a".repeat(49)}...</code>`);
    expect(out).not.toMatch(loneSurrogate);
  },
);

test.each([
  ["Grep", { pattern: "b".repeat(39) + "😀x" }, 40],
  ["Grep", { pattern: "b".repeat(29) + "😀x", path: "/a/b/c" }, 30],
  ["WebSearch", { query: "b".repeat(49) + "😀x" }, 50],
])("%s keeps whole characters when its text is cut", (tool, input, max) => {
  const out = formatToolStatus(tool as string, input as Record<string, unknown>);
  expect(out).toContain("b".repeat((max as number) - 1) + "...");
  expect(out).not.toMatch(loneSurrogate);
});

test("an emoji that fits whole before the limit is kept", () => {
  const out = formatToolStatus("Bash", { command: "a".repeat(48) + "😀" + "tail" });
  expect(out).toContain("a".repeat(48) + "😀...");
});

test.each([
  ["leading spaces, trimmed away", "   " + "a".repeat(49) + "😀tail"],
  ["a space after the emoji", "a".repeat(49) + "😀 tail"],
  ["a newline after the emoji", "a".repeat(49) + "😀\ntail"],
  ["leading newline and trailing space", "\n" + "a".repeat(49) + "😀 \ntail "],
])("a cut emoji stays whole with %s", (_, command) => {
  const out = formatToolStatus("Bash", { command });
  expect(out).toBe(`▶️ <code>${"a".repeat(49)}...</code>`);
  expect(out).not.toMatch(loneSurrogate);
});

// Text that already holds half an emoji: a lone high surrogate right at the limit, followed
// by a space, is dropped too, so the status never ends in a broken character.
test("a lone half emoji followed by a space at the limit is dropped", () => {
  const out = formatToolStatus("Bash", { command: "a".repeat(49) + "\ud83d tail" });
  expect(out).toBe(`▶️ <code>${"a".repeat(49)}...</code>`);
  expect(out).not.toMatch(loneSurrogate);
});

test.each([
  ["at the very end", "a".repeat(49) + "😀"],
  ["at the end before trimmed spaces", "a".repeat(49) + "😀   "],
  ["at the end before a trimmed newline", "a".repeat(49) + "😀\n"],
])("an emoji %s that crosses the limit stays whole", (_, command) => {
  const out = formatToolStatus("Bash", { command });
  expect(out).toBe(`▶️ <code>${"a".repeat(49)}...</code>`);
  expect(out).not.toMatch(loneSurrogate);
});

// Only the broken half is dropped: a cut that ends in a space keeps it, as before the fix.
test.each([
  ["git commit -m " + "a".repeat(35) + " tail", "git commit -m " + "a".repeat(35) + " "],
  ["a".repeat(47) + "😀 tail", "a".repeat(47) + "😀 "],
])("a cut that ends in a space keeps it: %s", (command, shown) => {
  expect(formatToolStatus("Bash", { command })).toBe(`▶️ <code>${shown}...</code>`);
});

describe("convertMarkdownToHtml links", () => {
  test("a plain link becomes an anchor", () => {
    expect(convertMarkdownToHtml("see [docs](https://example.com/a) now")).toBe(
      'see <a href="https://example.com/a">docs</a> now',
    );
  });

  test("a URL with parentheses keeps them, with nothing left over", () => {
    expect(
      convertMarkdownToHtml(
        "See [Rust](https://en.wikipedia.org/wiki/Rust_(programming_language)) now",
      ),
    ).toBe('See <a href="https://en.wikipedia.org/wiki/Rust_(programming_language)">Rust</a> now');
  });

  test("parentheses after the link stay plain text", () => {
    expect(convertMarkdownToHtml("([a](https://x.test/p)) and [b](https://x.test/q_(r)_s)")).toBe(
      '(<a href="https://x.test/p">a</a>) and <a href="https://x.test/q_(r)_s">b</a>',
    );
  });

  test("two links on one line stay separate", () => {
    expect(convertMarkdownToHtml("[a](https://x.test/(1)) [b](https://x.test/2)")).toBe(
      '<a href="https://x.test/(1)">a</a> <a href="https://x.test/2">b</a>',
    );
  });

  test("empty parentheses in a URL are kept", () => {
    expect(convertMarkdownToHtml("[a](https://x.test/f())")).toBe(
      '<a href="https://x.test/f()">a</a>',
    );
  });

  test("a closed group ends at its own ')', not a later one", () => {
    expect(convertMarkdownToHtml("[a](https://x.test/(1)) and (note)")).toBe(
      '<a href="https://x.test/(1)">a</a> and (note)',
    );
  });

  test("an unclosed '(' in a URL still links, as before", () => {
    expect(convertMarkdownToHtml("[x](https://a.test/f(x)")).toBe(
      '<a href="https://a.test/f(x">x</a>',
    );
  });

  test("a target with a space still links, as before", () => {
    expect(convertMarkdownToHtml("[a](https://x.test/p q)")).toBe(
      '<a href="https://x.test/p q">a</a>',
    );
  });

  test("an unclosed '(' stops at the first ')', so later text stays visible", () => {
    expect(convertMarkdownToHtml("[x](https://a.test/f(x) and (note) end")).toBe(
      '<a href="https://a.test/f(x">x</a> and (note) end',
    );
  });

  test("an empty target stays plain text", () => {
    expect(convertMarkdownToHtml("[a]() and [b](())")).toBe('[a]() and <a href="()">b</a>');
  });

  test("a closed group cannot run past its own ')'", () => {
    expect(convertMarkdownToHtml("[a](https://x.test/(1)2)more)")).toBe(
      '<a href="https://x.test/(1)2">a</a>more)',
    );
  });

  test("a target with a space keeps the old rule, even with parentheses", () => {
    expect(convertMarkdownToHtml("[a](https://x.test/a b_(c)) end")).toBe(
      '<a href="https://x.test/a b_(c">a</a>) end',
    );
    expect(convertMarkdownToHtml("[a](https://x.test/(a b))")).toBe(
      '<a href="https://x.test/(a b">a</a>)',
    );
  });

  test("an unclosed '(' inside a parenthetical stops at the first ')'", () => {
    expect(convertMarkdownToHtml("(see [x](https://a.test/f(x) for more)")).toBe(
      '(see <a href="https://a.test/f(x">x</a> for more)',
    );
  });

  test("an unclosed '(' before a line break stops at the first ')'", () => {
    expect(convertMarkdownToHtml("[x](https://a.test/f(x)\nfoo)")).toBe(
      '<a href="https://a.test/f(x">x</a>\nfoo)',
    );
    expect(convertMarkdownToHtml("[x](https://a.test/f(x)\tfoo)")).toBe(
      '<a href="https://a.test/f(x">x</a>\tfoo)',
    );
  });

  test("an unclosed '(' with a title still links, as before", () => {
    expect(convertMarkdownToHtml('[x](https://a.test/f(x "t")')).toBe(
      '<a href="https://a.test/f(x &quot;t&quot;">x</a>',
    );
  });

  test("an empty label stays plain text", () => {
    expect(convertMarkdownToHtml("[](https://x.test/p)")).toBe("[](https://x.test/p)");
  });
});

// One case per open point of the review: each either renders the parenthesised URL whole or
// keeps exactly what the old `[^)]+` rule gave.
describe("convertMarkdownToHtml link edge cases from review", () => {
  test.each([
    [
      "a later stray ')' after a parenthesised URL stays text",
      "[Rust](https://w.test/Rust_(lang));later) ok",
      '<a href="https://w.test/Rust_(lang)">Rust</a>;later) ok',
    ],
    [
      "empty brackets in the address still link",
      "[f](https://x.test/f())",
      '<a href="https://x.test/f()">f</a>',
    ],
    [
      "a target with a title links to the target alone",
      '[a](https://x.test "t")',
      '<a href="https://x.test">a</a>',
    ],
    ["an empty target stays plain text", "[a]()", "[a]()"],
    [
      "an unclosed '(' with a title still links, as before",
      '[x](https://a.test/f(x "t")',
      '<a href="https://a.test/f(x &quot;t&quot;">x</a>',
    ],
    ["an empty label stays plain text", "[](https://x.test/p)", "[](https://x.test/p)"],
    [
      "a line break inside the brackets keeps the old rule",
      "[a](https://x.test/(a\nb)) end",
      '<a href="https://x.test/(a\nb">a</a>) end',
    ],
    [
      "a tab inside the brackets keeps the old rule",
      "[a](https://x.test/(a\tb)) end",
      '<a href="https://x.test/(a\tb">a</a>) end',
    ],
    [
      "a target over a line break still links, as before",
      "[a](https://x.test/a\nb)",
      '<a href="https://x.test/a\nb">a</a>',
    ],
  ])("%s", (_name, input, expected) => {
    expect(convertMarkdownToHtml(input)).toBe(expected);
  });
});

// A URL with a bracket group plus a quoted title was cut at the group's `)`, which left
// `"Rust")` after the link. Every link without that shape keeps its old output.
describe("convertMarkdownToHtml link with brackets and a title", () => {
  test.each([
    [
      "a double-quoted title",
      '[Rust](https://en.wikipedia.org/wiki/Rust_(lang) "Rust") now',
      '<a href="https://en.wikipedia.org/wiki/Rust_(lang)">Rust</a> now',
    ],
    [
      "a single-quoted title",
      "[Rust](https://en.wikipedia.org/wiki/Rust_(lang) 'Rust') now",
      '<a href="https://en.wikipedia.org/wiki/Rust_(lang)">Rust</a> now',
    ],
    [
      "two groups and spaces around the title",
      '[a](https://x.test/(1)_(2)  "t" )',
      '<a href="https://x.test/(1)_(2)">a</a>',
    ],
    [
      "a title with a bracket in it",
      '[a](https://x.test/(1) "t (x)") end',
      '<a href="https://x.test/(1)">a</a> end',
    ],
    [
      "an empty bracket group",
      '[a](https://x.test/f() "t") end',
      '<a href="https://x.test/f()">a</a> end',
    ],
    [
      "a tab after the title",
      '[a](https://x.test/(1) "t"\t)',
      '<a href="https://x.test/(1)">a</a>',
    ],
    [
      "a title with &, < and >",
      '[a](https://x.test/(1) "Rust & Go <3>") end',
      '<a href="https://x.test/(1)">a</a> end',
    ],
    [
      "a tab between the URL and the title",
      '[a](https://x.test/(1)\t"t") end',
      '<a href="https://x.test/(1)">a</a> end',
    ],
    [
      "an empty single-quoted title",
      "[a](https://x.test/(1) '') end",
      '<a href="https://x.test/(1)">a</a> end',
    ],
    [
      "a tab after a single-quoted title",
      "[a](https://x.test/(1) 't'\t) end",
      '<a href="https://x.test/(1)">a</a> end',
    ],
    ["an empty title", '[a](https://x.test/(1) "")', '<a href="https://x.test/(1)">a</a>'],
    [
      "a later quoted aside is not taken as the title",
      '[a](https://x.test/(1) "t") and "y")',
      '<a href="https://x.test/(1)">a</a> and &quot;y&quot;)',
    ],
  ])("%s", (_name, input, expected) => {
    expect(convertMarkdownToHtml(input)).toBe(expected);
  });

  test.each([
    [
      "an unclosed '(' with a title",
      '[x](https://a.test/f(x "t")',
      '<a href="https://a.test/f(x &quot;t&quot;">x</a>',
    ],
    [
      "brackets and a word that is not a quoted title",
      "[a](https://x.test/(1) t)",
      '<a href="https://x.test/(1">a</a> t)',
    ],
    [
      "brackets and an unclosed title",
      '[a](https://x.test/(1) "t)',
      '<a href="https://x.test/(1">a</a> &quot;t)',
    ],
    [
      "brackets and a title over a line break",
      '[a](https://x.test/(1) "t\nu")',
      '<a href="https://x.test/(1">a</a> &quot;t\nu&quot;)',
    ],
    [
      "a title with no space before it",
      '[a](https://x.test/(1)"t u")',
      '<a href="https://x.test/(1">a</a>&quot;t u&quot;)',
    ],
    [
      "a line break before the title",
      '[a](https://x.test/(1)\n"t")',
      '<a href="https://x.test/(1">a</a>\n&quot;t&quot;)',
    ],
    [
      "a single-quoted title over a line break",
      "[a](https://x.test/(1) 't\nu')",
      "<a href=\"https://x.test/(1\">a</a> 't\nu')",
    ],
    [
      "a line break after the title",
      '[a](https://x.test/(1) "t"\n)',
      '<a href="https://x.test/(1">a</a> &quot;t&quot;\n)',
    ],
    [
      "a '*' in the title that pairs with a later one",
      '[a](https://x.test/(1) "t*x") and y* end',
      '<a href="https://x.test/(1">a</a> &quot;t<b>x&quot;) and y</b> end',
    ],
    [
      "a '_' in a single-quoted title that pairs with a later one",
      "[a](https://x.test/(1) ' _t') and y_ end",
      "<a href=\"https://x.test/(1\">a</a> ' <i>t') and y</i> end",
    ],
    [
      "a double-quoted title closing bold opened before the link",
      '*x [a](https://x.test/(1) "t*")',
      '<b>x <a href="https://x.test/(1">a</a> &quot;t</b>&quot;)',
    ],
    [
      "a single-quoted title closing italic opened before the link",
      "x _y [a](https://x.test/(1) 't_') end",
      "x <i>y <a href=\"https://x.test/(1\">a</a> 't</i>') end",
    ],
    [
      "italic opened in the URL after the bracket group",
      '[a](https://x.test/_(1)_b "t") and c_ end',
      '<a href="https://x.test/_(1">a</a><i>b &quot;t&quot;) and c</i> end',
    ],
    [
      "bold opened in the URL after the bracket group",
      '[a](https://x.test/(1)*b "t") and c* end',
      '<a href="https://x.test/(1">a</a><b>b &quot;t&quot;) and c</b> end',
    ],
    [
      "italic opened in the URL before the bracket group",
      '[a](https://x.test/_b(1) "t") and c_ end',
      '<a href="https://x.test/<i>b(1">a</a> &quot;t&quot;) and c</i> end',
    ],
    [
      "bold opened inside the first bracket group",
      '[a](https://x.test/(*b) "t") and c* end',
      '<a href="https://x.test/(<b>b">a</a> &quot;t&quot;) and c</b> end',
    ],
    [
      "bold opened inside a second bracket group",
      '[a](https://x.test/(1)(*b) "t") and c* end',
      '<a href="https://x.test/(1">a</a>(<b>b) &quot;t&quot;) and c</b> end',
    ],
  ])("keeps the old output: %s", (_name, input, expected) => {
    expect(convertMarkdownToHtml(input)).toBe(expected);
  });
});

// A URL without brackets and a quoted title kept the title in the href, so the link opened
// a wrong page. The title is dropped, as for a URL with brackets.
describe("convertMarkdownToHtml link without brackets and with a title", () => {
  test.each([
    ["a double-quoted title", '[a](https://x.test "t")', '<a href="https://x.test">a</a>'],
    ["a single-quoted title", "[a](https://x.test 't') end", '<a href="https://x.test">a</a> end'],
    ["an empty title", '[a](https://x.test "")', '<a href="https://x.test">a</a>'],
    [
      "a title with spaces",
      '[a](https://x.test/p?q=1 "a b c")',
      '<a href="https://x.test/p?q=1">a</a>',
    ],
    [
      "a tab before the title",
      '[a](https://x.test\t"t") end',
      '<a href="https://x.test">a</a> end',
    ],
    [
      "spaces around the title",
      '[a](https://x.test  "t" ) end',
      '<a href="https://x.test">a</a> end',
    ],
    [
      "a title with &, < and >",
      '[a](https://x.test "Rust & Go <3>")',
      '<a href="https://x.test">a</a>',
    ],
    [
      "a title with a bracket in it",
      '[a](https://x.test "t (x)") end',
      '<a href="https://x.test">a</a> end',
    ],
    [
      "a later quoted aside is not taken as the title",
      '[a](https://x.test "t") and "y")',
      '<a href="https://x.test">a</a> and &quot;y&quot;)',
    ],
    [
      "two links with titles on one line",
      "[a](https://x.test \"t\") and [b](https://y.test 'u')",
      '<a href="https://x.test">a</a> and <a href="https://y.test">b</a>',
    ],
    [
      "an unclosed '(' after the link",
      '[a](https://x.test "t") (x',
      '<a href="https://x.test">a</a> (x',
    ],
    [
      "a query string with & in the URL",
      '[a](https://x.test/?a=1&b=2 "t")',
      '<a href="https://x.test/?a=1&amp;b=2">a</a>',
    ],
    [
      "an apostrophe in the URL",
      '[a](https://x.test/it\'s "t")',
      '<a href="https://x.test/it\'s">a</a>',
    ],
    [
      "an apostrophe in the URL and a single-quoted title",
      "[a](https://x.test/it's 't')",
      '<a href="https://x.test/it\'s">a</a>',
    ],
    [
      "a double quote in the URL",
      '[a](https://x.test/a"b "t")',
      '<a href="https://x.test/a&quot;b">a</a>',
    ],
    ["a '>' in the URL", '[a](https://x.test/a>b "t")', '<a href="https://x.test/a&gt;b">a</a>'],
  ])("%s", (_name, input, expected) => {
    expect(convertMarkdownToHtml(input)).toBe(expected);
  });

  test.each([
    ["no title", "[a](https://x.test) end", '<a href="https://x.test">a</a> end'],
    ["a space before the ')'", "[a](https://x.test ) end", '<a href="https://x.test ">a</a> end'],
    [
      "a word that is not a quoted title",
      "[a](https://x.test t)",
      '<a href="https://x.test t">a</a>',
    ],
    ["an unclosed title", '[a](https://x.test "t)', '<a href="https://x.test &quot;t">a</a>'],
    [
      "a title with no space before it",
      '[a](https://x.test"t")',
      '<a href="https://x.test&quot;t&quot;">a</a>',
    ],
    [
      "a title over a line break",
      '[a](https://x.test "t\nu")',
      '<a href="https://x.test &quot;t\nu&quot;">a</a>',
    ],
    [
      "a line break before the title",
      '[a](https://x.test\n"t")',
      '<a href="https://x.test\n&quot;t&quot;">a</a>',
    ],
    [
      "a line break after the title",
      '[a](https://x.test "t"\n)',
      '<a href="https://x.test &quot;t&quot;\n">a</a>',
    ],
    ["only a title", '[a]( "t")', '<a href=" &quot;t&quot;">a</a>'],
    [
      "a '*' in the title that pairs with a later one",
      '[a](https://x.test "t*x") and y* end',
      '<a href="https://x.test &quot;t<b>x&quot;">a</a> and y</b> end',
    ],
    [
      "a title closing bold opened before the link",
      '*x [a](https://x.test "t*")',
      '<b>x <a href="https://x.test &quot;t</b>&quot;">a</a>',
    ],
    [
      "italic opened in the URL",
      '[a](https://x.test/_b "t") and c_ end',
      '<a href="https://x.test/<i>b &quot;t&quot;">a</a> and c</i> end',
    ],
  ])("keeps the old output: %s", (_name, input, expected) => {
    expect(convertMarkdownToHtml(input)).toBe(expected);
  });
});
