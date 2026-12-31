// Robot flows as a model returns them, and their way into proofmill.play.json. They are written with
// the acceptance tests, before the code, by a family that will not write it.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { JsonSchema } from '../agents/types.ts';
import { loadPlay, PLAY_FILE, type PlayConfig, type Step } from './play.ts';

const DO = ['tap', 'type', 'press', 'expect', 'gone', 'reload', 'keeps', 'shot', 'net'] as const;

export interface NewFlow {
  name: string;
  covers: string;
  steps: { do: (typeof DO)[number]; target: string; text: string }[];
}

const S = { type: 'string' } as const;
const strict = (properties: Record<string, JsonSchema>): JsonSchema => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

export const FLOWS_SCHEMA: JsonSchema = {
  type: 'array',
  items: strict({ name: S, covers: S, steps: { type: 'array', items: strict({ do: { enum: [...DO] }, target: S, text: S }) } }),
};

export const FLOWS = `Also write "flows": what a robot user plays on the screen against this request. The author of
the code cannot change them; with the tests they decide what "works" means.
- 2 to 5 flows when the request changes what a user sees, none otherwise: the normal way first, then what
  people really do: a wrong or empty entry, doing it twice, leaving and coming back. Every flow ends by
  checking something the user would see, and fails on the current app.
- Steps: tap (target = the exact text on the button or link), type (target = the field's label, text =
  what is typed), press (target = a key such as "Enter"), expect / gone (target = text that must be / must
  not be on the screen), reload, keeps (target = CSS id such as "#total"; its text must survive a
  reload), shot (target = a short name), net (target = "slow", "fail" or "offline": from then on what the
  app asks for comes late, comes back as an error, or not at all; "ok" ends it). Leave unused fields "".
- When the request makes a screen that can be empty, waits for data, can fail, or is what a new user meets
  first, cover those states too, each in a flow with this name: "state-first-opening", "state-empty",
  "state-loading", "state-error", "state-offline". Each says what the user can see and still do.
- Use screen texts exactly as <request> and <plan> write them; where they name none, choose a plain one:
  the author must follow your flow. Each flow starts from a freshly opened, empty app.
- Do not check anything random or time-dependent. Do not repeat a flow in <existing_flows>.`;

const toStep = (s: NewFlow['steps'][number]): Step =>
  (s.do === 'reload' ? { reload: true } : s.do === 'type' ? { type: [s.target, s.text] } : { [s.do]: s.target }) as Step;

/** Adds flows whose names are new; existing ones are never touched. A useless answer changes nothing. */
export function addFlows(repo: string, flows: NewFlow[]): { added: string[]; error?: string } {
  const file = path.join(repo, PLAY_FILE);
  const before = readFileSync(file, 'utf8');
  const config = loadPlay(repo);
  const taken = new Set(config.flows.map((f) => f.name));
  const fresh = flows.filter((f) => !taken.has(f.name) && taken.add(f.name));
  if (!fresh.length) return { added: [] };
  writeFileSync(file, `${JSON.stringify({ ...config, flows: [...config.flows, ...fresh.map((f) => ({ name: f.name, steps: f.steps.map(toStep) }))] }, null, 2)}\n`);
  try {
    loadPlay(repo);
  } catch (e) {
    writeFileSync(file, before); // a broken flow file would stop every later task
    return { added: [], error: (e as Error).message };
  }
  return { added: fresh.map((f) => f.name) };
}

/**
 * Two parts that each added flows to one file: both sets, in one file. Undefined when they changed
 * the same flow or setting differently; a person or the chat has to choose then.
 */
export function mergeFlows(base: string, ours: string, theirs: string): string | undefined {
  try {
    const [b, o, t] = [base, ours, theirs].map((x) => JSON.parse(x) as PlayConfig);
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
    const rest = ({ flows: _, ...r }: PlayConfig) => r;
    if (!same(rest(o), rest(t)) && !same(rest(b), rest(t)) && !same(rest(b), rest(o))) return undefined;
    const flows = [...o.flows];
    for (const f of t.flows) {
      const i = flows.findIndex((x) => x.name === f.name);
      const was = b.flows.find((x) => x.name === f.name);
      if (i === -1) {
        if (!was) flows.push(f);
        else if (!same(was, f)) return undefined; // one side removed it, the other changed it
      } else if (!same(flows[i], f) && !same(was, f)) {
        if (!same(was, flows[i])) return undefined;
        flows[i] = f;
      }
    }
    return `${JSON.stringify({ ...(same(rest(b), rest(o)) ? rest(t) : rest(o)), flows }, null, 2)}\n`;
  } catch {
    return undefined;
  }
}
