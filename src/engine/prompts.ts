// Step prompts for the task engine. Short, result-first, and they say where to look:
// the engine has already found the files, so a worker is told not to search the repository.

import type { JsonSchema } from '../agents/types.ts';
import { FLOWS_SCHEMA } from '../play/flows.ts';

const fileList: JsonSchema = {
  type: 'array',
  items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
};

/** Corrections of files that exist: only the lines that change. */
const editList: JsonSchema = {
  type: 'array',
  items: { type: 'object', properties: { path: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } }, required: ['path', 'find', 'replace'], additionalProperties: false },
};

const EDITS = `- Change an existing file only through "edits", never by returning it whole: "find" is text that stands
  in the file exactly once, copied character by character with enough around it, "replace" is what comes
  in its place. Several small edits are better than one large one.`;

export const acceptanceSchema = (flows: boolean): JsonSchema => ({
  type: 'object',
  properties: { visible: fileList, hidden: fileList, ...(flows ? { flows: FLOWS_SCHEMA } : {}), notes: { type: 'string' } },
  required: ['visible', 'hidden', ...(flows ? ['flows'] : []), 'notes'],
  additionalProperties: false,
});

/** A low-risk screen task: the robot's flows are the acceptance, files only for real logic. */
export const FLOWS_ONLY = `This is a small screen change: leave "visible" and "hidden" empty. The flows are the check.`;

export const ACCEPTANCE = `Write acceptance tests for the request below, from the request and the interfaces only.
- Do not implement anything. Tests must fail on the current code and pass once the request is done.
- Use the project's test runner and file naming (see <test_runner> and <existing_tests>).
- Put most cases in "visible". Put 1-3 extra cases in "hidden": other inputs for the same behaviour,
  so code that special-cases the visible tests fails them. Hidden tests must not repeat visible titles.
- Paths are relative to the repo root and must be test files. Do not browse the repository.
- Return files only inside your JSON answer. Do not create, edit or run any file: the engine
  writes and runs them. Your whole reply is the JSON object, nothing else.`;

/** Added when the task names rules of the plan. */
export const RULE_TAGS = `<request> lists numbered rules of the plan (K3) or findings of a review (B12-3fa1). Every one needs at least one visible test (or robot
flow, if you write flows) that checks it and carries its number in its own name, not only in a group's
name: "K3: an empty title is refused", "B12-3fa1: a long verdict stays on the picture". Write the name as a plain
string right in test('...'): a name built in a loop, by a helper or from a template is not found. One test may carry two numbers only if it checks both.
A number on a test that does not check its rule is a wrong test. Rules that cannot be tested here need none.`;

export const REPRO_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    test: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
    root_cause: { type: 'string' },
    evidence: { type: 'string' },
  },
  required: ['test', 'root_cause', 'evidence'],
  additionalProperties: false,
};

export const REPRO = `Write one test that reproduces the reported bug, and state its root cause.
- The test must fail on the current code because of this bug, and pass once it is fixed.
- root_cause: the exact place (file:line) and why it is wrong. evidence: what in the code shows it.
- Use the files in <context>; read at most 3 more. Do not fix the bug.
- Return files only inside your JSON answer. Do not create, edit or run any file: the engine
  writes and runs them. Your whole reply is the JSON object, nothing else.`;

export const PRODUCE = `Make the change described in <request>. Work only inside this directory.
- Make the tests listed in <acceptance_tests> pass. Do not edit, delete, skip or weaken them, or
  change test settings; the engine checks this and stops the task.
- If a listed test is wrong (it contradicts <request> or the project's own rules), do not bend the
  code or its types to fit it. Write the correct code and end your report with one line per test:
  TEST_WRONG: <test file>:<line> - <what the request or the code says instead>
- New logic without a listed test needs one you write yourself (new files are fine).
- The engine also rejects copied code, new exports nobody uses, raw HTML from values, SQL or shell
  commands built from values, and similar known holes.
- Do not add a dependency unless the request needs it; the engine checks every new package.
- Handle errors explicitly; do not swallow them.
- <decisions> and <earlier_decisions>, if there, hold for the whole project: use the same names and
  shapes. If you had to choose one that later parts must follow, end your report with a line for each
  (at most 5): DECISION: <the name or shape, and what it is for>
- Start from the files in <context>; do not search the whole repository.
- <parallel_work>, if there, is what other workers are building right now: do not build it or touch
  its files. <seen_before>, if there, lists mistakes that already cost a round here.
- End with a short report: what changed (file list), what you ran, what is left.`;

/** Goes with every piece of work that changes a screen. */
export const SCREEN_RULES = `- This is a finished product, not a trial. Every state the user can meet has its own screen: first
  launch, nothing there yet, waiting, went wrong (with a way on), offline.
- Few words. Before you write one, ask whether an icon, a picture, a colour, a number or a movement
  tells it. No explaining paragraphs, no text that repeats what the screen shows. Keep words for unclear
  icons, money, deleting and consent. The robot counts the words on each screen.
- Every icon-only control has a name for screen readers; touch targets are at least 44 px.
- Motion has a reason (where something went, what succeeded), is short, and is calm or absent when the
  user has turned motion off (prefers-reduced-motion).
- It fits from a 360 px phone to a tablet.`;

export const FIX = `The previous attempt did not pass the engine's checks. Fix only what <failures> shows.
Same rules as before: tests and test settings stay as they are; no swallowed errors.
If a failing test is itself wrong, do not bend the code to it; end with a line
TEST_WRONG: <test file>:<line> - <what the request or the code says instead>
End with a short report: what changed, what you ran.`;

export const TEST_CRITIC = `Another model wrote <tests> for <request>, before the code exists. Once locked, they decide
what "works" means. Say what it forgot and what it got wrong; you do not write the tests.
- missing: behaviour that <request> or <plan> states, or a wrong, empty, repeated or limit input whose
  result follows from them, that no test checks. The most costly first, at most 5.
- wrong: a test that contradicts <request>, <plan> or the project's own types and rules, or that would
  fail a correct implementation because it fixes something nobody asked for.
- "from" is the sentence it follows from. Without one, leave the point out: do not invent rules.
- Files under "hidden" are kept from the author of the code; name them as you name the others.
- An empty list is a fine answer. Your whole reply is the JSON object. Do not browse, create or run files.`;

export const TEST_CRITIC_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { points: { type: 'array', items: {
    type: 'object',
    properties: { kind: { enum: ['missing', 'wrong'] }, where: { type: 'string' }, problem: { type: 'string' }, from: { type: 'string' } },
    required: ['kind', 'where', 'problem', 'from'],
    additionalProperties: false,
  } } },
  required: ['points'],
  additionalProperties: false,
};

export const TEST_ANSWER = `<tests> are yours. Another model read them and raised <points>. Judge each one against
<request> and the project's real types and rules, not by who is right more often.
- Accept it only if it follows from them; otherwise reject it and say what they really ask for.
- For an accepted "missing" point add a test case, for a "wrong" one correct the case under its old name.
- A [types] point comes from the project's own type check, run on your files: always correct it, using
  the real types in <repo_map>. An import of something the request asks to create may stay unresolved.
${EDITS}
- "visible" and "hidden" hold only files that are new, whole. Keep every other case, name and check. "flows", if asked for, holds only additional robot flows, with new names.
- One entry in "answers" per point, in the same order.
- Your whole reply is the JSON object, nothing else. Do not browse, create or run files.`;

export const testAnswerSchema = (flows: boolean): JsonSchema => ({
  type: 'object',
  properties: {
    answers: { type: 'array', items: { type: 'object', properties: { accepted: { type: 'boolean' }, why: { type: 'string' } }, required: ['accepted', 'why'], additionalProperties: false } },
    edits: editList, visible: fileList, hidden: fileList, ...(flows ? { flows: FLOWS_SCHEMA } : {}),
  },
  required: ['answers', 'visible', 'hidden', ...(flows ? ['flows'] : [])],
  additionalProperties: false,
});

export const DISPUTE = `The worker who wrote the code says some acceptance tests are wrong. Judge each claim
against <request> and the project's real types and rules, not against the code's author. <project_files> are the
files the tests use, as they were before this work; <failures> is what the checks say now.
- If the claim is right, correct only the disputed point; keep every other case, every test name and
  check. If the claim is wrong, change nothing for it and say why.
${EDITS}
- "files" stays empty; use it only when a file has to be written anew.
- "upheld" is true only if at least one claim is right.
- Your whole reply is the JSON object, nothing else. Do not browse, create or run files.`;

export const HIDDEN_DISPUTE = `<tests> are acceptance tests the author of the code cannot see. <problem> says what happened. Judge the
tests against <request> and <project_files> (the project's files before this work).
- If a case never ran, write it so that the project's runner runs it, under a plain name in test('...').
- If a case fails, ask whether <request> really demands what it checks. If it does, the code is wrong: "upheld"
  is false. If it demands something nobody asked for, misuses a type or cannot work, correct only that point.
- Keep every other case, every name and every check.
${EDITS}
- "files" stays empty; use it only when a file has to be written anew.
- "upheld" is true only if you changed a test.
- Your whole reply is the JSON object, nothing else. Do not browse, create or run files.`;

export const DISPUTE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { upheld: { type: 'boolean' }, reason: { type: 'string' }, edits: editList, files: fileList },
  required: ['upheld', 'reason', 'files'],
  additionalProperties: false,
};

export const WITH_PROOF = `For every critical or high finding also write its proof in "test": one test file that
fails on the current code because of that defect and passes once it is fixed. Use the project's
runner (<test_runner>) and file naming, a new path relative to the repo root, and only names you can see
in the Context. Only a finding whose test fails here changes the code. If you are sure of a serious
defect but no test can show it, report it with path and content "": the owner decides then. Also leave
them "" for medium and low findings.
Write no other file; the engine runs the tests.`;

export const REBUT = `Another reviewer reports the serious defects in <findings> about the change in <context>. No test
has shown them yet. Try to refute each one: follow the code yourself and look for what already prevents it.
- stands = false: say exactly what in the code or the request makes it no defect.
- stands = true: only if you can name the input or order of events that breaks it. Then write the proof in
  "test": one test file that fails on the current code because of that defect and passes once it is fixed,
  with the project's runner (<test_runner>), a new path relative to the repo root, and only names you can
  see here. If no test can show it, leave path and content "".
- "proof" tells whether its own test was run and passed: then it did not show the defect.
- One verdict per finding, with its id. Your whole reply is the JSON object; the engine runs the tests.`;

export const REBUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { verdicts: { type: 'array', items: {
    type: 'object',
    properties: {
      id: { type: 'integer' }, stands: { type: 'boolean' }, reason: { type: 'string' },
      test: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
    },
    required: ['id', 'stands', 'reason', 'test'],
    additionalProperties: false,
  } } },
  required: ['verdicts'],
  additionalProperties: false,
};

export const DIAGNOSE = `A worker tried to do <request> and its change (<diff>) keeps failing the checks in <failures>. You
did not write it. Find out which one is wrong, following the failing case step by step:
- code: the request is clear and the test follows from it; the change does it wrong.
- request: it is unclear, contradicts itself, <decisions> or the project, or asks for something impossible.
- test: the locked test asks for something <request> does not say, or contradicts it.
Choose request or test only when no correct code could pass, or when two readings are equally possible.
- where: the sentence, test or file it is about. problem: what is wrong there, in one or two sentences.
- suggestion: for code, what to change; otherwise the exact sentence the plan should say instead.
- who_decides: "owner" only for taste, money, accounts, legal or scope; everything else is "planner".
- For request and test, write problem and suggestion in English. Your whole reply is the JSON object.`;

export const DIAGNOSE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { cause: { enum: ['code', 'request', 'test'] }, where: { type: 'string' }, problem: { type: 'string' }, who_decides: { enum: ['planner', 'owner'] }, suggestion: { type: 'string' } },
  required: ['cause', 'where', 'problem', 'who_decides', 'suggestion'],
  additionalProperties: false,
};

export const FINDING_FIX = `Fix the proven defects in <findings>. Each has a test in <proof_tests> that fails now.
Make those tests pass without editing them. Keep all other tests passing.
End with a short report: what changed, what you ran.`;

export function section(name: string, body: string): string {
  return `<${name}>\n${body.trimEnd()}\n</${name}>`;
}
