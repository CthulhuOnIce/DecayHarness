import { expect, test } from "bun:test";
import { NoBackend } from "../src/backends/none";
import { checkGraph } from "../src/core/graph";
import { loadPipeline } from "../src/core/yamlio";
import { textToCases, casesToText } from "../web/src/lib/cases-text";
import { setup, until } from "./helpers";

const YAML = `
name: Branch
stages:
  what:
    type: branch
    cases:
      person: person
      organization: [organization, business, church]
      building: [building, site, "/^(parcel|space)$/", address]
    on: { person: p, organization: o, building: b, other: x }
  p: { type: end, title: person }
  o: { type: end, title: organization }
  b: { type: end, title: building }
  x: { type: end, title: other }
`;

async function route(subject: { name: string; kind?: string; address?: string }) {
  const { engine } = await setup({ p: YAML }, new NoBackend());
  const run = await engine.createRun({ pipelineId: "p", title: subject.name, issue: "", subjects: [subject] });
  const done = await until(engine, run.id, "succeeded", "failed");
  const line = engine.store.log(run.id).find((e) => e.kind === "branch")!;
  return { end: done.stage, line };
}

test("a branch routes by the subject's kind, by what its name looks like when it has none, and to other", async () => {
  expect((await route({ name: "Palace Theater", kind: "building" })).end).toBe("b");
  expect((await route({ name: "Palace Theater", kind: "Building" })).end).toBe("b");
  expect((await route({ name: "Lot 4", kind: "parcel" })).end).toBe("b");
  expect((await route({ name: "Sears, Roebuck & Co.", kind: "organization" })).end).toBe("o");
  const person = await route({ name: "John A. Smith" });
  expect(person.end).toBe("p");
  expect(person.line.body).toContain("is “person” → **person**");
  expect((await route({ name: "Sears, Roebuck & Co." })).end).toBe("o"); // no kind: its name looks like a business
  expect((await route({ name: "900-910 Broadway" })).end).toBe("b"); // shape "address"
  expect((await route({ name: "The Great Fire", kind: "event" })).end).toBe("x");
});

test("branch outcomes are its cases and other; unrouted cases are flagged", () => {
  const { pipeline } = loadPipeline(YAML.replace("building: b, ", ""));
  const diags = checkGraph(pipeline!);
  expect(diags.some((d) => d.stage === "what" && /building/.test(d.message))).toBe(true);
  expect(loadPipeline(YAML.replace("person: person", "other: person")).diagnostics.some((d) => /taken/.test(d.message))).toBe(true);
});

test("the editor's text form for cases", () => {
  const { cases, errors } = textToCases("person = person\nbuilding = building, site, /^(parcel|space)$/\n\nbad line\nother = x");
  expect(cases).toEqual({ person: ["person"], building: ["building", "site", "/^(parcel|space)$/"] });
  expect(errors).toHaveLength(2);
  expect(textToCases(casesToText(cases)).cases).toEqual(cases);
});

test("a vars stage routes `new` when a variable gained values, and goes round until nothing is new", async () => {
  const yaml = `
name: Loop
stages:
  seed:
    type: vars
    set: { addresses: "900-904 Broadway", queue: ["906 Broadway", "908 Broadway"] }
    on: { done: grow }
  grow:
    type: vars
    max_visits: 5
    set:
      addresses: { add: "\${queue:first}" }
      queue: { set: "\${queue}", remove: "\${queue:first}" }
    if_new: addresses
    on: { new: grow, done: end, exhausted: end }
  end: { type: end }
`;
  const { engine } = await setup({ p: yaml }, new NoBackend());
  const run = await engine.createRun({ pipelineId: "p", title: "x", issue: "" });
  await until(engine, run.id, "succeeded", "failed");
  expect(engine.runVariables(run.id)[""]!.addresses).toEqual(["900-904 Broadway", "906 Broadway", "908 Broadway"]);
  const grows = engine.store.log(run.id).filter((e) => e.kind === "vars" && e.stage === "grow");
  expect(grows.map((e) => e.outcome)).toEqual(["new", "new", "done"]);
  expect(grows[0]!.body).toContain("so round again");
});
