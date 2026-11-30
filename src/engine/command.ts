/** Command stages: run a process in the workspace, pass/fail on exit code. */
import type { CommandStage } from "../core/schema";
import { expandVars } from "../core/schema";

export interface CommandResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export async function runCommand(opts: {
  stage: CommandStage;
  cwd: string;
  vars: Record<string, string>;
  env: Record<string, string>;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
}): Promise<CommandResult> {
  const { stage } = opts;
  const argv = Array.isArray(stage.run)
    ? stage.run.map((a) => expandVars(a, opts.vars))
    : process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", expandVars(stage.run, opts.vars)]
      : ["/bin/sh", "-c", expandVars(stage.run, opts.vars)];
  const started = Date.now();
  const timeoutMs = stage.timeout ? stage.timeout * 60_000 : 0;

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: stage.cwd ? expandVars(stage.cwd, { ...opts.vars, workspace: opts.cwd }) : opts.cwd,
      env: { ...process.env, ...opts.env, ...stage.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Own process group so a kill takes shell children (e.g. test runners) with it.
      detached: process.platform !== "win32",
    });
  } catch (err) {
    const output = `failed to start ${argv[0]}: ${(err as Error).message}`;
    opts.onOutput(output);
    return { code: null, output, timedOut: false, aborted: false, durationMs: 0 };
  }

  let timedOut = false;
  let aborted = false;
  const kill = () => {
    try {
      if (process.platform === "win32") Bun.spawnSync(["taskkill", "/pid", String(proc.pid), "/T", "/F"]);
      else process.kill(-proc.pid, "SIGKILL");
    } catch {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
  };
  const timer = timeoutMs ? setTimeout(() => ((timedOut = true), kill()), timeoutMs) : null;
  const onAbort = () => ((aborted = true), kill());
  opts.signal.addEventListener("abort", onAbort, { once: true });

  const limit = stage.output_limit;
  let tail = "";
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = dec.decode(value, { stream: true });
      tail = (tail + text).slice(-limit * 2);
      opts.onOutput(text);
    }
  };
  await Promise.all([pump(proc.stdout as ReadableStream<Uint8Array>), pump(proc.stderr as ReadableStream<Uint8Array>)]);
  const code = await proc.exited;
  if (timer) clearTimeout(timer);
  opts.signal.removeEventListener("abort", onAbort);
  const output = tail.length > limit ? `… (truncated)\n${tail.slice(-limit)}` : tail;
  return { code, output, timedOut, aborted, durationMs: Date.now() - started };
}
