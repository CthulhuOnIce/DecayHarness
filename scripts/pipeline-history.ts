/**
 * Record a hash of every version of the bundled pipelines that was ever
 * committed (pipelines/.history.json). A user's copy that matches one of them
 * was never edited, so starting the server can update it to the bundled
 * version (or remove it, when the pipeline was retired). Run it before
 * committing a change to pipelines/.
 */
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipelineHash } from "../src/engine/bundled";

const root = resolve(import.meta.dir, "..");
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: root });
  if (r.exitCode) throw new Error(r.stderr.toString());
  return r.stdout.toString();
};
const history: Record<string, string[]> = {};
for (const commit of git("log", "--format=%H", "--", "pipelines").split("\n").filter(Boolean)) {
  for (const path of git("ls-tree", "--name-only", commit, "pipelines/").split("\n").filter((p) => /\.ya?ml$/.test(p))) {
    const name = path.slice("pipelines/".length);
    const h = pipelineHash(git("show", `${commit}:${path}`));
    (history[name] ??= []).includes(h) || history[name]!.push(h);
  }
}
const sorted = Object.fromEntries(Object.keys(history).sort().map((k) => [k, history[k]!.sort()]));
writeFileSync(join(root, "pipelines", ".history.json"), JSON.stringify(sorted, null, 1) + "\n");
console.log(`${Object.keys(sorted).length} pipelines, ${Object.values(sorted).flat().length} versions`);
