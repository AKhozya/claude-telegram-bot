# Security Model

## Permission Mode: Full Bypass

**This bot runs Claude Code with all permission prompts disabled.**

```typescript
// src/session.ts
permissionMode: "bypassPermissions";
allowDangerouslySkipPermissions: true;
```

This means Claude can:

- **Read and write files** without asking for confirmation
- **Execute shell commands** without permission prompts
- **Use all tools** (Bash, Edit, Write, etc.) autonomously

This is intentional. The bot is designed for personal use from mobile, where confirming every file read or command would be impractical.

**This is not configurable** - the bot always runs in bypass mode. If you need permission prompts, use Claude Code directly instead.

## Threat Model

The bot is designed for **personal use by trusted users**. The primary threats we defend against:

1. **Unauthorized access** - Someone discovers or steals your bot token
2. **Prompt injection** - Malicious content in messages tries to manipulate Claude
3. **Accidental damage** - Legitimate users accidentally running destructive commands
4. **Credential exposure** - Attempts to extract API keys, passwords, or secrets

## Defense in Depth

### Layer 1: User Allowlist

Only Telegram users whose IDs are in `TELEGRAM_ALLOWED_USERS` can interact with the bot.

```
User sends message → Check user ID in allowlist → Reject if not authorized
```

- User IDs are numeric and cannot be spoofed in Telegram
- Get your ID from [@userinfobot](https://t.me/userinfobot)
- Unauthorized updates are dropped silently — no message and no log entry, so the bot never advertises itself to strangers. The one exception is a button press: the bot answers it with an empty acknowledgement, so Telegram clears the button's loading spinner, and the stranger still sees no text

### Layer 2: Rate Limiting

Token bucket rate limiting prevents abuse even if credentials are compromised.

```
Default: 20 requests per 60 seconds per user
```

Configure via:

- `RATE_LIMIT_ENABLED` - Enable/disable (default: true)
- `RATE_LIMIT_REQUESTS` - Requests per window (default: 20)
- `RATE_LIMIT_WINDOW` - Window in seconds (default: 60)

### Layer 3: Pre-Execution Tool Gate

A `PreToolUse` SDK hook (`src/session.ts`, backed by `evaluateToolUse` in `src/security.ts`) runs before every tool call and returns `permissionDecision: "deny"` for anything it rejects. Under `bypassPermissions` this is the enforcing control for native tools — nothing else stops a Read, Write, Edit or Bash call.

`session.ts` hands the same two sets to the SDK, so each one enforces at two layers:

| Set                     | SDK option        | What the SDK option covers                                                                                                                     | Why the hook still checks it                                                |
| ----------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `ALLOWED_BUILTIN_TOOLS` | `options.tools`   | Built-ins only. A name it omits never enters the model's context. It does not govern MCP tools: `ask_user` and `send_file` survive `tools: []` | The hook must not depend on that option holding, so it denies by default    |
| `DENIED_TOOLS`          | `disallowedTools` | The same names, plus a harness-internal spawn that holds the tool object without a name lookup                                                 | Redundant for anything the model calls by name, and kept for the spawn case |

How far the internal-spawn coverage reaches is unverified. A skill that runs in a subagent is the case it leaves open; see the `Skill` note in `src/security.ts`.

Because `options.tools` does not govern MCP tools, the hook's default-deny admits an `mcp__<server>__<tool>` name only if `<server>` is a key in `mcp-config.ts`. Those calls continue to the argument branch below. The gate also refuses a name in which either part contains `__` or starts or ends with `_`. If the gate accepts those forms, a name can identify two server/tool pairs: `mcp__ask-user__x__run` may come from an unconfigured server `ask-user__x`.

The bot needs this rule because the CLI serves `mcp__` tools from other sources too:

| Source                                 | Probe result with `strictMcpConfig: true`                                 |
| -------------------------------------- | ------------------------------------------------------------------------- |
| A plugin enabled in `settings.json`    | Yes: the 2026-10-17 pod probe lists `mcp__explain-as__show` (CLI 2.1.301) |
| A claude.ai connector (Gmail, Drive …) | No: 0 tools with it on, 58 with it off (Mac, CLI 2.1.302)                 |

It denies:

- Any built-in tool absent from `ALLOWED_BUILTIN_TOOLS`. The gate defaults to deny, so it refuses a tool a CLI bump introduces before anyone classifies it
- Any MCP tool whose server is not a key in `mcp-config.ts`
- Tools in `DENIED_TOOLS`
- `WebFetch` with a non-string `url`, and — when `url` is a non-empty string — a non-`http(s)` scheme, an unparseable URL, `localhost` / `*.localhost` / `*.local` / `*.internal` / `metadata.google.internal`, or a host resolving into `0/8`, `10/8`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `::1`, `::`, `fe80::/10` or `fc00::/7`. Domain names are resolved and every returned address re-checked, so `evil.example.com A 169.254.169.254` is caught; resolution failure blocks. **Not** a full public/private classifier — CGNAT (`100.64/10`) and other reserved ranges are not covered, and active DNS rebinding needs IP pinning the SDK does not expose. Egress policy is the backstop.
- `Bash` commands failing the command-safety checks in Layer 6
- `Read`/`Write`/`Edit`/`NotebookEdit` on paths outside `ALLOWED_PATHS` **and** outside the three `TEMP_PATHS` (see Layer 5 — temp is allowed for read _and_ write). One exemption: a native `Read` under `$HOME/.claude/` is allowed even when that directory is not in `ALLOWED_PATHS`, so Claude can load its own config and skills. It fails closed if `HOME` is unset.
- Within those same four tools, denied by name even inside an allowed path: credential stores (read and write), and the bot's own session, restart and audit files (read and write — reading exfils conversations, writing is DoS)
- Code-execution control files (`settings*.json`, `.claude/hooks/**`, `.claude/plugins/**`, `.mcp.json`) — **write only**. `Read` is deliberately exempt so Claude can inspect its own config; the sandbox's `denyWrite` covers the Bash path separately
- `Grep`/`Glob` with a search path outside the allowlist. Note this branch checks `isPathAllowed` only; the named runtime-file denials above do not apply to it
- Any configured **MCP** tool (`mcp__server__tool`) called with a `file_path` argument, on the same terms as `Read` but without the `$HOME/.claude/` exemption — credential stores, the bot's runtime files, and anything outside `ALLOWED_PATHS` + `TEMP_PATHS`. This exists for the bundled `send_file`, which reads a path and publishes it to Telegram: the same shape as `Artifact` in `DENIED_TOOLS`. The branch keys on the _argument_, not on `mcp__send-file__send_file` — the server half of that name comes from whatever key `mcp-config.ts` uses, so renaming it must not reopen the hole, and any future MCP taking a `file_path` is covered without a code change

`session.ts` registers the hook without a matcher, so it sees MCP tools as well as built-ins. That matters because the branches for built-in tools do not check MCP arguments. A configured MCP call passes the default-deny and runs the `file_path` branch. If it has no `file_path`, it reaches the allow tail with no argument check.

Every branch keys on the name the runtime serves, which is not the name `sdk-tools.d.ts` declares:

| Runtime name | SDK alias | Declared schema  | The hook receives |
| ------------ | --------- | ---------------- | ----------------- |
| `Task`       | `Agent`   | `AgentInput`     | `Task`            |
| `Read`       | —         | `FileReadInput`  | `Read`            |
| `Write`      | —         | `FileWriteInput` | `Write`           |
| `Edit`       | —         | `FileEditInput`  | `Edit`            |

The SDK maps an alias to its runtime name through `toolAliases`, so `disallowedTools` accepts either spelling. A branch keyed on a name the runtime never serves is dead code that reads as coverage, so a test asserts every name the gate branches on is in `ALLOWED_BUILTIN_TOOLS`.

What the MCP branch does **not** cover, stated plainly so it is not mistaken for containment:

- **Other argument names and shapes.** It matches a top-level string `file_path`, the schema the bundled `send_file` uses. A third-party MCP taking `path`, `source`, or a nested `{file: {path}}` reaches the allow tail. Adding any third-party MCP to `mcp-config.ts` means revisiting this branch — the aliases are deliberately not guessed at, because widening the net would also reject tools whose `file_path` is remote rather than local.
- **TOCTOU and hard links.** The path is canonicalized at check time and opened later by the server, and a hard link inside an allowed path names a credential inode under a benign path. Neither is closed here.
- **It is not the last line.** With `BASH_SANDBOX_ENABLED=false` — which is how this runs in-cluster, because bubblewrap needs user namespaces the pod's `seccompProfile: RuntimeDefault` blocks — `Bash` can already `cat ~/.ssh/id_ed25519`; Layer 6's patterns do not deny it. The MCP branch closes the _one-tool-call_ exfil that prompt injection reaches for, and raises the cost of the rest. It does not make credentials unreachable, and Layer 4 being off is the reason.

The hook does **not** bind Bash syscalls. That is Layer 4's job, and the two are deliberately separate.

### Layer 4: OS Bash Sandbox

Bash runs inside an OS-level sandbox — Seatbelt on macOS, bubblewrap on Linux (`src/sandbox.ts`). Writes are confined to `ALLOWED_PATHS` plus one scratch dir (`/tmp/ctb-sandbox`); credential directories and the bot's own session/restart/audit files are read-denied.

Fail-closed and **on by default**. An unrecognized value keeps it on; only an explicit `false`/`0`/`off`/`no` disables it:

```bash
BASH_SANDBOX_ENABLED=false
```

Set that **only** where bubblewrap cannot get unprivileged user namespaces — a hardened container (`seccompProfile: RuntimeDefault`, caps dropped), where the pod itself is the sandbox. Leaving it on there makes every Bash command fail closed.

With the sandbox off, Layer 6's pattern matching is the only _filesystem_ containment left on Bash — a real gap, not a redundancy. The env scrub (`sanitizeEnv`) and `strictMcpConfig` are independent of the sandbox and stay on either way.

### Layer 5: Path Validation

File operations are restricted to explicitly allowed directories.

```
Default allowed paths:
- CLAUDE_WORKING_DIR (or $HOME if unset)
- ~/Documents
- ~/Downloads
- ~/Desktop
- ~/.claude
```

Customize via `ALLOWED_PATHS` (comma-separated). Setting it **overrides** the defaults — include `~/.claude` if you want plan mode to work.

**Path containment:**

- Symlinks resolve before the check
- A `..` segment applies to the resolved physical path, so it cannot cancel a symlink and escape
- A path matches an allowed directory itself, or anything under it

**Exception for temp files:**

- `/tmp/`, `/private/tmp/` and the process's own canonical `TMPDIR` are allowed, for **write as well as read** — `isPathAllowed` checks them before `ALLOWED_PATHS` and returns early. On macOS that is one directory under `/var/folders`, not the whole tree: the sibling `C` directory there is the user's cache
- This enables handling of Telegram-downloaded files and the `ask_user` IPC files
- Named exceptions still apply inside them: `Read`/`Write`/`Edit`/`NotebookEdit` on the session, restart and audit files are denied by path. `Grep`/`Glob` are not covered by that denial — a search rooted in `/tmp` can still match them

### Layer 6: Command Safety

Dangerous shell commands are blocked as defense-in-depth.

**This denylist is best-effort only and trivially bypassable by construction** — an attacker who controls the command string has many spellings for the same effect. Real containment comes from Layers 3, 4 and 5, plus running the bot in a container. Treat this layer as a guard against accidents, not against an adversary.

#### Completely Blocked Patterns

These patterns are **always rejected**, regardless of context:

| Pattern          | Reason                |
| ---------------- | --------------------- |
| `rm -rf /`       | System destruction    |
| `rm -rf ~`       | Home directory wipe   |
| `rm -rf $HOME`   | Home directory wipe   |
| `sudo rm`        | Privileged deletion   |
| `:(){ :\|:& };:` | Fork bomb             |
| `> /dev/sd`      | Disk overwrite        |
| `mkfs.`          | Filesystem formatting |
| `dd if=`         | Raw disk operations   |

#### Path-Validated Commands

`rm` commands (that don't match blocked patterns above) are **allowed but path-validated**:

```bash
rm file.txt              # Allowed if in ALLOWED_PATHS
rm /etc/passwd           # Blocked - outside ALLOWED_PATHS
rm -rf ./node_modules    # Allowed if cwd is in ALLOWED_PATHS
rm -r /tmp/mydir         # Allowed - /tmp is always permitted
```

Every non-flag target is checked, not just the first — one out-of-bounds target rejects the whole command. Tokens starting with `-` are skipped as flags.

### Layer 7: System Prompt

Claude receives a safety prompt that instructs it to:

1. **Never delete files without explicit confirmation** - Must ask "Are you sure?"
2. **Only access allowed directories** - Refuse operations outside them
3. **Never run dangerous commands** - Even if asked
4. **Ask for confirmation on destructive actions**

**This layer is advisory, not enforcing.** A prompt cannot stop a tool call, and prompt injection targets it directly. The pre-execution gate (Layer 3) and the OS sandbox (Layer 4) are what actually deny; the prompt only makes compliance the default path.

### Layer 8: Audit Logging

Audit records are attempted for authorized messages and their responses, and for rate-limit
rejections; see the limits below for when a record is dropped instead. Unauthorized updates
(dropped silently) and queries that fail mid-processing leave no record.

```
Log location: /tmp/claude-telegram-audit.log (configurable)
```

Logged events:

- `message` - User messages and Claude responses
- `rate_limit` - Rate limit events

Enable JSON format for easier parsing: `AUDIT_LOG_JSON=true`

**Under `AUDIT_LOG_JSON` the record is unredacted** — the whole Telegram message and Claude's
whole reply, where the text format truncates both at 500 characters. So the log is opened
with `O_NOFOLLOW | O_NONBLOCK`, and each record is written only after the open descriptor is
confirmed to be a regular file, owned by this process's uid, with no group or other
permission bits. A file that fails is chmod'd once; if it still fails, **the record is
dropped** and the reason printed to stderr. That is deliberate: on a shared host the default
path sits in `/tmp`, where anyone can leave a symlink, a FIFO, or a pre-created
world-readable file, and a log written into one is both a leak and not the record its
operator thinks they have.

Three limits worth knowing:

- **Audit availability is deniable.** A local user who pre-creates the path in a way that
  fails the check suppresses every record — dropping beats leaking, but "all interactions are
  logged" then stops being true. Set `AUDIT_LOG_PATH` somewhere only this user can write.
- A chmod repairs the mode but not a descriptor somebody already holds on that inode. Rotate
  a log that was ever world-readable rather than trusting the repair.
- Mode bits say nothing about extended ACLs.

## What This Doesn't Protect Against

1. **Malicious authorized users** - If you add someone to the allowlist, they have full access
2. **Zero-day vulnerabilities** - Unknown bugs in Claude, the SDK, or dependencies
3. **Physical access** - Someone with access to the machine running the bot
4. **Network interception** - Though Telegram uses encryption
5. **A second agent started from Bash** - `DENIED_TOOLS` refuses the SDK's subagent tool (`Task`, `Agent` in the types) because it
   "spawns a subagent with its OWN Bash/file tools — a second exec surface this process's
   `PreToolUse` hook never reaches". Anything Bash can launch is that same surface: the container
   image ships an authenticated `codex` CLI, and `codex exec …` starts a fully-trusted agent with
   its own shell, model and approval policy, outside `evaluateToolUse` entirely. A string denylist
   does not close this — writing a script to an allowed path and running it defeats any pattern.
   The containment is the pod, not this process. Precisely: the `codex` invocation itself is a Bash
   call and _is_ evaluated by `evaluateToolUse`; what escapes is everything Codex does afterwards,
   through its own shell and its own approval policy. Note the asymmetry deliberately — the
   gate denies the subagent tool at three layers and Codex at none, though only the latter matches
   how it is reached.
   Running Codex `danger-full-access` inside a container is OpenAI's own documented guidance when
   the container is the intended boundary, so this is the accepted posture, not an oversight.

## Recommendations

1. **Keep the allowlist small** - Only add users you fully trust
2. **Use a dedicated working directory** - Don't point at `/` or `~`
3. **Review audit logs periodically** - Look for suspicious patterns
4. **Keep dependencies updated** - Security patches for the SDK and Telegram library
5. **Use a dedicated API key** - Create a separate Anthropic API key for the bot
6. **Put the audit log where only this user can write** - Set `AUDIT_LOG_PATH` off a shared `/tmp`; see Layer 8 on why a pre-created path suppresses every record

## Incident Response

If you suspect unauthorized access:

1. **Stop the bot**: `launchctl unload ~/Library/LaunchAgents/com.claude-telegram-ts.plist`
2. **Revoke the Telegram bot token**: Message @BotFather and create a new token
3. **Review audit logs**: Check `/tmp/claude-telegram-audit.log`
4. **Check for file changes**: Review recent activity in allowed directories
5. **Update credentials**: Rotate any API keys that may have been exposed

## Security Updates

If you discover a security issue:

1. **Don't open a public GitHub issue**
2. Contact the maintainer privately
3. Allow time for a fix before disclosure
