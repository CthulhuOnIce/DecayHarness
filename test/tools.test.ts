import { expect, test } from "bun:test";
import { FakeMcp, MockBackend, type MockScript } from "../src/backends/mock";
import { OpencodeBackend } from "../src/backends/opencode";
import { ToolAttachments } from "../src/backends/tools";
import { setup, until } from "./helpers";

const BASE = { mcpBaseUrl: () => "http://127.0.0.1:9" };
const ONE_WRITER = `name: w
stages:
  dev: { type: agent, prompt: p, on: { submitted: ok } }
  ok: { type: end }
`;

test("tools that dropped while the agent worked are put back before its next turn, and it is told", async () => {
  let backend!: MockBackend;
  const seen: string[] = [];
  const script: MockScript = async (t) => {
    seen.push(t.text);
    if (t.stageTurn === 1) {
      backend.dropTools(t.directory); // the service restarted the folder: the agent can't finish
      return { lastText: "I don't have a decay_submit tool." };
    }
    expect((await backend.mcp.status(t.directory)).state).toBe("connected");
    await t.hooks.tool(t.runId, "decay_submit", { summary: "done" });
  };
  backend = new MockBackend({ script });
  const { engine } = await setup(ONE_WRITER, backend, BASE);
  const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
  const done = await until(engine, run.id, "succeeded", "failed");
  expect(done.status).toBe("succeeded");
  const lines = engine.store.log(run.id).filter((e) => /DecayHarness tools/.test(e.body)).map((e) => e.body);
  expect(lines).toEqual(["The DecayHarness tools had dropped (missing); reconnected them."]);
  expect(seen[1]).toContain("had dropped and are reconnected now, so `decay_submit` is available again");
});

test("when the service says the tools' connection failed, they're put back at once, mid-turn", async () => {
  let backend!: MockBackend;
  const script: MockScript = async (t) => {
    backend.dropTools(t.directory, "failed", true);
    await Bun.sleep(50);
    expect((await backend.mcp.status(t.directory)).state).toBe("connected");
    await t.hooks.tool(t.runId, "decay_submit", { summary: "done" });
  };
  backend = new MockBackend({ script });
  const { engine } = await setup(ONE_WRITER, backend, BASE);
  const run = await engine.createRun({ pipelineId: "p", title: "t", issue: "i" });
  expect((await until(engine, run.id, "succeeded", "failed")).status).toBe("succeeded");
  const lines = engine.store.log(run.id).filter((e) => /DecayHarness tools/.test(e.body)).map((e) => e.body);
  expect(lines).toEqual(["The DecayHarness tools had dropped (connection failed: fetch failed); reconnected them."]);
});

test("folders the service treats as one place: a warning, and one run ending doesn't take the other's tools", async () => {
  const mcp = new FakeMcp();
  mcp.where = () => "/repo";
  const tools = new ToolAttachments(mcp);
  expect(await tools.attach("/repo/articles/a", "http://h/mcp/a")).toEqual({});
  const second = await tools.attach("/repo/articles/b", "http://h/mcp/b");
  expect(second.warning).toContain("treats this run's folder and another running article's as one place (/repo)");
  await tools.detach("/repo/articles/b");
  // Still there, and pointed back at the run that's still going.
  expect(mcp.removes).toEqual([]);
  expect(mcp.urlAt("/repo/articles/a")).toBe("http://h/mcp/a");
  await tools.detach("/repo/articles/a");
  expect(mcp.removes).toEqual(["/repo/articles/a"]);
});

test("folders that are their own places don't share: each run's tools come and go on their own", async () => {
  const mcp = new FakeMcp();
  const tools = new ToolAttachments(mcp);
  await tools.attach("/a", "u/a");
  expect(await tools.attach("/b", "u/b")).toEqual({});
  await tools.detach("/a");
  expect(mcp.removes).toEqual(["/a"]);
  expect(mcp.urlAt("/b")).toBe("u/b");
  expect(await tools.ensure("/b", "u/b")).toEqual({ repaired: false });
});

test("OpenCode: the tools are registered with an hour for a call, so slow lookups and questions don't drop them", async () => {
  const calls: { op: string; input: any }[] = [];
  const client = {
    mcp: {
      add: async (input: any) => void calls.push({ op: "add", input }),
      connect: async (input: any) => void calls.push({ op: "connect", input }),
      remove: async (input: any) => void calls.push({ op: "remove", input }),
      list: async () => ({ location: { directory: "/a" }, data: [{ name: "decay", status: { status: "connected" } }] }),
    },
  };
  const b = new OpencodeBackend();
  (b as unknown as { client: unknown }).client = client;
  await b.attachTools("/a", "http://127.0.0.1:9/mcp/r1");
  const add = calls.find((c) => c.op === "add")!.input;
  expect(add.server).toBe("decay");
  expect(add.config).toEqual({ type: "remote", url: "http://127.0.0.1:9/mcp/r1", oauth: false, timeout: { execution: 3_600_000 } });
  expect(await b.ensureTools("/a", "http://127.0.0.1:9/mcp/r1")).toEqual({ repaired: false });
});
