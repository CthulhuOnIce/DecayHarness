/** A run's conversation as a standalone markdown document (the article itself is exported as a bundle). */
import type { Finding, LogEntry, RunDetail } from "../core/types";

const VERB: Partial<Record<LogEntry["kind"], string>> = {
  issue: "opened the run",
  submission: "submitted the article",
  check: "checked the bundle",
  verdict: "reviewed",
  command: "ran a command",
  plan: "proposed a plan",
  research: "answered the question",
  question: "asked a question",
  answer: "answered",
  comment: "commented",
};

export function exportMarkdown(d: RunDetail, opts: { bundle?: string | null; images?: string | null; titles?: Record<string, string> } = {}): string {
  const { run, log } = d;
  const title = (id: string | null) => (id ? (opts.titles?.[id] ?? id) : "");
  const out: string[] = [];
  out.push(`# ${run.title}`, "");

  const meta: [string, string][] = [
    ["Pipeline", run.pipelineName],
    ["Status", run.status + (run.error ? ` (${run.error})` : "")],
    ["Article folder", run.workspace ? `\`${run.workspace}\`` : "not started"],
    ["Revisions", String(d.revisions.length)],
    ["Started", when(run.created)],
    ["Last update", when(run.updated)],
    ["Steps", String(run.steps)],
    ["Cost", `$${run.costUsd.toFixed(run.costUsd < 0.1 ? 4 : 2)}`],
  ];
  const models = [...new Set(d.sessions.filter((s) => !s.parentId).map((s) => `${title(s.stage)}: ${s.model ?? "OpenCode default"}`))];
  if (models.length) meta.push(["Models", models.join("; ")]);
  if (d.batch) meta.push(["Batch", d.batch.name]);
  out.push("| | |", "|---|---|", ...meta.map(([k, v]) => `| ${k} | ${v.replace(/\|/g, "\\|")} |`), "");

  const issue = log.find((e) => e.kind === "issue");
  out.push("## Brief", "", stripTitle(issue?.body ?? run.issue, run.title) || "_No description._", "");
  out.push("## Conversation", "");

  for (const e of log) {
    if (e.kind === "issue") continue;
    if (e.kind === "transition") {
      const to = String(e.data?.to ?? "");
      out.push(`> **${e.outcome}** → ${title(to) || to}`, "");
      continue;
    }
    if (e.kind === "revision") {
      out.push(`- ${demote(e.body.trim()).replace(/\n+/g, "\n  ")}`, "");
      continue;
    }
    if (e.kind === "system") {
      out.push(`_${e.body.replace(/\n+/g, " ")}_ (${when(e.ts)})`, "");
      continue;
    }

    const who = e.stage && e.author !== "human" ? title(e.stage) || e.author : e.author;
    const verb = e.kind === "gate" ? (e.outcome === "pass" ? "approved" : "requested changes") : e.data?.forced ? "forced an outcome" : (VERB[e.kind] ?? e.kind);
    const bits = [`**${who}** ${verb}`];
    if (e.visit && e.visit > 1) bits.push(`round ${e.visit}`);
    if (e.outcome) bits.push(`\`${e.outcome}\``);
    out.push(`### ${bits.join(" · ")}`, `<sub>${when(e.ts)}</sub>`, "");

    if (e.kind === "plan" && e.data?.summary) out.push(`**${String(e.data.summary)}**`, "");
    if (e.kind === "research" && e.data?.confidence) out.push(`_Confidence: ${String(e.data.confidence)}_`, "");
    if (e.kind === "answer" && e.data?.question) out.push(quote(String(e.data.question)), "");
    out.push(demote(e.body.trim()), "");

    const findings = (e.data?.findings as Finding[] | undefined) ?? [];
    if (findings.length) {
      out.push("**Findings**", "");
      for (const f of findings) {
        const where = f.path ? ` \`${f.path}\`` : f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
        out.push(`- **${f.severity}**${where}: ${f.issue}${f.suggestion ? `\n  - Suggestion: ${f.suggestion}` : ""}`);
      }
      out.push("");
    }
    const briefs = Object.entries((e.data?.briefs as Record<string, string> | undefined) ?? {});
    if (briefs.length) {
      out.push("**Briefs**", "");
      for (const [id, b] of briefs) out.push(`- **${title(id) || id}**: ${b.replace(/\n+/g, " ")}`);
      out.push("");
    }
    if (e.kind === "question") {
      if (e.data?.context) out.push("**Context:** " + String(e.data.context), "");
      const options = (e.data?.options as string[] | undefined) ?? [];
      if (options.length) out.push(`**Options:** ${options.join(" · ")}`, "");
    }
  }

  const open = d.asks.filter((a) => !a.resolved);
  if (open.length) {
    out.push("## Waiting on you", "");
    for (const a of open) out.push(`- **${a.kind}** (${title(a.stage) || a.stage}): ${a.body.replace(/\n+/g, " ")}`);
    out.push("");
  }

  if (opts.bundle) {
    out.push("## The bundle", "", "```json", opts.bundle.trimEnd().replace(/```/g, "ˋˋˋ"), "```", "");
    if (opts.images?.trim()) out.push("## The images", "", demote(opts.images.trim()), "");
  }

  out.push("---", `_Exported from DecayHarness on ${when(Date.now())}. Run \`${run.id}\`._`, "");
  return out.join("\n");
}

/** Push headings inside an entry below the entry's own heading (outside code fences). */
function demote(body: string): string {
  let fenced = false;
  return body
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced) return line;
      const m = /^(#{1,6})(\s.*)$/.exec(line);
      return m ? "#".repeat(Math.min(6, m[1]!.length + 3)) + m[2] : line;
    })
    .join("\n");
}

function when(ts: number): string {
  return new Date(ts).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function quote(s: string): string {
  return s
    .trim()
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

/** The issue entry starts with "# <title>"; the document already has it. */
function stripTitle(body: string, title: string): string {
  return body.replace(new RegExp(`^#\\s+${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*`), "").trim();
}

export function exportFilename(title: string, id: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return `${slug || "run"}-${id.slice(-6)}.md`;
}
