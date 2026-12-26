import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const { runSafetyHook, runner } = await import("./safety-hook");

// Real scripts on disk: the thing under test is a real spawn, and mocking it away would
// leave the exit-code contract — the entire point of the module — unexercised.
const scratch = mkdtempSync(join(tmpdir(), "safety-hook-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const realSpawn = runner.spawn;
const savedEnv = process.env.SAFETY_HOOK;
afterEach(() => {
  runner.spawn = realSpawn;
  if (savedEnv === undefined) delete process.env.SAFETY_HOOK;
  else process.env.SAFETY_HOOK = savedEnv;
});

// Every script reads all of its input first, as the real hook does. A script that exits
// without reading can be gone before runSafetyHook writes, and that write then fails with
// EPIPE and denies — a race the test would lose now and then on a loaded CI runner.
// `$input` holds what was read.
function script(name: string, body: string, mode = 0o755): string {
  const path = join(scratch, name);
  writeFileSync(path, `#!/bin/bash\ninput=$(cat)\n${body}\n`);
  chmodSync(path, mode);
  process.env.SAFETY_HOOK = path;
  return path;
}

const INPUT = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };

test("unset SAFETY_HOOK leaves the layer off", async () => {
  delete process.env.SAFETY_HOOK;
  expect(await runSafetyHook(INPUT)).toEqual({ allowed: true });
});

test("blank SAFETY_HOOK leaves the layer off", async () => {
  process.env.SAFETY_HOOK = "   ";
  expect(await runSafetyHook(INPUT)).toEqual({ allowed: true });
});

test("exit 0 allows", async () => {
  script("ok.sh", "exit 0");
  expect(await runSafetyHook(INPUT)).toEqual({ allowed: true });
});

test("exit 2 denies and carries the script's stderr as the reason", async () => {
  script("block.sh", 'echo "BLOCKED: no" >&2\nexit 2');
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toBe("BLOCKED: no");
});

test("exit 2 with no stderr still denies, with a fallback reason", async () => {
  script("silent-block.sh", "exit 2");
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toBe("blocked by the safety hook");
});

// The script aborts on `${HOME:?}` this way, which must never read as "allow".
test("exit 1 denies — a hook that cannot decide must not allow", async () => {
  script("broken.sh", 'echo "HOME must be set" >&2\nexit 1');
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toContain("exited 1");
});

test("a missing script denies rather than disabling the layer", async () => {
  process.env.SAFETY_HOOK = join(scratch, "does-not-exist.sh");
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toContain("could not run");
});

test("a non-executable script denies", async () => {
  script("noexec.sh", "exit 0", 0o644);
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toContain("could not run");
});

// Either wording is a pass: the child's own timeout kills it and that reads as a signal,
// but if a grandchild is holding the pipes the wall-clock deadline gets there first. Which
// one wins is a platform detail; denying is not.
test("a hung script denies", async () => {
  script("hang.sh", "sleep 30");
  runner.spawn = (cmd: string[]) =>
    Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 200 });
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toMatch(/killed by|did not finish within/);
}, 12000);

// Drives the wall-clock deadline directly, with a process whose pipes never close and
// whose exit never resolves. A real script cannot be relied on to get here: Bun's own
// timeout kills with SIGKILL, which nothing can trap, so on macOS that branch always wins
// the race. This is the shape a grandchild holding the pipes produces on Linux.
// Named for what a fake can actually show: that the kill is REQUESTED with signal 9. It
// cannot show the process died — nothing here reaps a real one.
test("a process that never finishes denies once the deadline passes, and a kill is requested", async () => {
  process.env.SAFETY_HOOK = script("unused.sh", "exit 0");
  let killedWith: number | undefined;
  runner.spawn = () =>
    ({
      stdin: { write() {}, end() {} },
      stdout: new ReadableStream({ start() {} }),
      stderr: new ReadableStream({ start() {} }),
      exited: new Promise(() => {}),
      signalCode: null,
      kill(signal: number) {
        killedWith = signal;
      },
    }) as unknown as ReturnType<typeof runner.spawn>;
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toContain("did not finish within");
  expect(killedWith).toBe(9);
}, 12000);

// The regression this guards: on Linux a `sleep` outliving the script inherits the write
// end of the pipe, so awaiting the output never resolves and the child's own timeout does
// nothing. Verdict is not the point here — returning at all is.
test("returns even when a grandchild holds the pipes open", async () => {
  script("orphan.sh", "sleep 30 &\nexit 0");
  const started = Date.now();
  const verdict = await runSafetyHook(INPUT);
  expect(Date.now() - started).toBeLessThan(7000);
  expect(typeof verdict.allowed).toBe("boolean");
}, 12000);

test("a spawn that throws denies instead of escaping the callback", async () => {
  script("ok.sh", "exit 0");
  runner.spawn = () => {
    throw new Error("boom");
  };
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toContain("boom");
});

test("a throw after spawn still denies rather than rejecting", async () => {
  script("ok.sh", "exit 0");
  runner.spawn = () =>
    ({
      stdin: {
        write() {
          throw new Error("stdin exploded");
        },
        end() {},
      },
    }) as unknown as ReturnType<typeof runner.spawn>;
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toContain("stdin exploded");
});

// Closing stdin is what lets a script that reads to EOF finish at all; without it this
// test would hit the timeout instead of returning the command it read.
test("the hook input reaches the script on stdin, and stdin is closed", async () => {
  script(
    "echo-stdin.sh",
    'cmd=$(jq -r ".tool_input.command" <<<"$input")\necho "saw:$cmd" >&2\nexit 2',
  );
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.reason).toBe("saw:ls");
});

// Holds the child back past its own exit before runSafetyHook writes, which is the race
// a loaded runner produces now and then. Scripts from script() wait for their input, so
// the verdict is still the script's own.
function spawnThenPause() {
  runner.spawn = (cmd: string[], timeoutMs: number) => {
    const proc = realSpawn(cmd, timeoutMs);
    Bun.sleepSync(200);
    return proc;
  };
}

test.each([
  ["ok.sh", "exit 0", { allowed: true }],
  ["block.sh", 'echo "BLOCKED: no" >&2\nexit 2', { allowed: false, reason: "BLOCKED: no" }],
  ["silent-block.sh", "exit 2", { allowed: false, reason: "blocked by the safety hook" }],
])("%s keeps its verdict when the write comes late", async (name, body, expected) => {
  script(name, body);
  spawnThenPause();
  expect(await runSafetyHook(INPUT)).toEqual(expected);
});

// The other side of the race: a script that exits 0 without reading its input is gone
// before the write, the write fails, and that must deny, not allow. The fake spawn waits
// until `ps` shows the child as exited (a zombie, or reaped already), not a fixed time: a
// fixed pause that ended before a slow bash exited would let the write succeed and fail
// this test for no fault of the hook. Our own pid is listed too, so a `ps` that cannot
// answer throws instead of reading as "child gone".
test("a script that exits 0 before its input is written still denies", async () => {
  const path = join(scratch, "no-read.sh");
  writeFileSync(path, "#!/bin/bash\nexit 0\n");
  chmodSync(path, 0o755);
  process.env.SAFETY_HOOK = path;
  runner.spawn = (cmd: string[], timeoutMs: number) => {
    const proc = realSpawn(cmd, timeoutMs);
    const giveUp = Date.now() + 5000;
    for (;;) {
      const rows = Bun.spawnSync(["ps", "-o", "pid=,stat=", "-p", `${process.pid},${proc.pid}`])
        .stdout.toString()
        .trim()
        .split("\n")
        .map((row) => row.trim().split(/\s+/));
      if (!rows.some(([pid]) => pid === String(process.pid))) {
        throw new Error("ps could not list processes");
      }
      const child = rows.find(([pid]) => pid === String(proc.pid));
      if (!child || child[1]?.startsWith("Z")) break;
      if (Date.now() > giveUp) throw new Error(`child still running (ps: ${child[1]})`);
      Bun.sleepSync(10);
    }
    return proc;
  };
  const verdict = await runSafetyHook(INPUT);
  expect(verdict.allowed).toBe(false);
  expect(verdict.reason).toContain("EPIPE");
});
