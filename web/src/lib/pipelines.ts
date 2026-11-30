import { loadPipeline, serialize, setIn } from "$core/yamlio";
import { api } from "./api";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Copy a pipeline under a new file name the user picks. `yaml` lets the editor
 * duplicate what's on screen, unsaved changes included. Returns the new id.
 */
export async function duplicatePipeline(id: string, yaml?: string): Promise<string | null> {
  const [list, source] = await Promise.all([api.pipelines(), yaml === undefined ? api.pipeline(id).then((p) => p.yaml) : Promise.resolve(yaml)]);
  const taken = new Set(list.map((p) => p.id));
  let suggestion = `${id}-copy`;
  for (let i = 2; taken.has(suggestion); i++) suggestion = `${id}-copy-${i}`;
  let name = prompt("File name for the copy (saved as <name>.yaml):", suggestion);
  if (name === null) return null;
  name = (name.trim() || suggestion).replace(/\.ya?ml$/, "");
  if (!ID.test(name)) throw new Error("Use letters, digits, dots, dashes or underscores, starting with a letter or digit.");
  if (taken.has(name)) throw new Error(`A pipeline called "${name}" already exists.`);

  // Rename the copy so the two are easy to tell apart; keep everything else (comments too).
  let text = source;
  const { doc } = loadPipeline(source);
  if (!doc.errors.length) {
    const current = String((doc.toJS() as { name?: unknown } | null)?.name ?? id);
    setIn(doc, ["name"], `${current} (copy)`);
    text = serialize(doc);
  }
  await api.savePipeline(name, text, true);
  return name;
}
