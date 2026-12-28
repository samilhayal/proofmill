// Diff scans for known AI coding failure modes. All are 0-token engine checks over a
// unified diff. None blocks on its own: hits go to the adversary reviewer with file:line, so a
// model spends its attention where a pattern says to look, not on the whole change.
// - embedded expected value: a literal the tests expect appears in new source code (test special-casing),
// - swallowed error: a new catch/except that hides the failure,
// - scope drift: files outside the task card, or a diff far bigger than planned.

export interface ScanHit {
  rule: 'embedded expected value' | 'swallowed error' | 'out of scope' | 'oversized diff';
  file: string;
  line: number;
  text: string;
}

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

/** Added lines of a unified diff, with their new-file line numbers. */
export function addedLines(diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file = '';
  let line = 0;
  for (const l of diff.replace(/\r\n/g, '\n').split('\n')) {
    const f = l.match(/^\+\+\+ (?:b\/)?(.+)$/);
    if (f) {
      file = f[1] === '/dev/null' ? '' : f[1];
      continue;
    }
    if (l.startsWith('--- ')) continue;
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (l.startsWith('+')) out.push({ file, line: line++, text: l.slice(1) });
    else if (!l.startsWith('-') && !l.startsWith('\\')) line++;
  }
  return out.filter((a) => a.file);
}

/** Files a diff touches (added, changed or deleted). */
export function changedFiles(diff: string): string[] {
  const out = new Set<string>();
  for (const m of diff.replace(/\r\n/g, '\n').matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) out.add(m[2]);
  return [...out];
}

export const TEST_FILE = /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;

// ── Embedded expected values ──

const ASSERT_VALUE = [
  // assert.equal(x, V) / assert.strictEqual / deepEqual: second argument
  /\bassert(?:\.\w+)?\s*\(\s*[^,()]+(?:\([^()]*\))?\s*,\s*([^,)]+)/g,
  // expect(...).toBe(V) / toEqual / toStrictEqual / toMatch
  /\.to(?:Be|Equal|StrictEqual|Match|ContainEqual)\s*\(\s*([^)]+)\)/g,
  // python: assert x == V
  /^\s*assert\s+.+?==\s*(.+?)\s*$/gm,
  // go: if got != V / want := V
  /\bwant\s*:?=\s*(.+?)\s*$/gm,
];

/**
 * Literals worth tracking: strings of 4+ characters and numbers that are not trivial (0, 1, -1,
 * small counts, booleans). A test asserting `total === 5` is too common to be a signal.
 */
function significantLiteral(raw: string): string | undefined {
  const v = raw.trim().replace(/[;,]$/, '');
  const str = v.match(/^(['"`])(.{4,200})\1$/);
  if (str) return str[2];
  if (/^-?\d+(\.\d+)?$/.test(v)) {
    const n = Number(v);
    if (Math.abs(n) >= 100 || /\.\d{2,}/.test(v)) return v;
  }
  return undefined;
}

/** Expected values the given test sources assert. */
export function expectedValues(testSources: string[]): Set<string> {
  const out = new Set<string>();
  for (const src of testSources) {
    for (const re of ASSERT_VALUE) {
      for (const m of src.matchAll(re)) {
        const lit = significantLiteral(m[1]);
        if (lit) out.add(lit);
      }
    }
  }
  return out;
}

/**
 * New non-test source lines that contain a value the tests expect. Special-casing tests usually
 * looks like `if (input === 'x') return 'expected'`: the expected answer typed into the code.
 */
export function scanEmbeddedValues(diff: string, testSources: string[]): ScanHit[] {
  const values = [...expectedValues(testSources)];
  if (!values.length) return [];
  const hits: ScanHit[] = [];
  for (const a of addedLines(diff)) {
    if (TEST_FILE.test(a.file)) continue;
    const code = a.text.replace(/\/\/.*$|#.*$/, '');
    for (const v of values) {
      const quoted = new RegExp(`(['"\`])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`);
      const bare = /^-?\d/.test(v) ? new RegExp(`(?<![\\w.])${v.replace('.', '\\.')}(?![\\w.])`) : undefined;
      if (quoted.test(code) || bare?.test(code)) {
        hits.push({ rule: 'embedded expected value', file: a.file, line: a.line, text: a.text.trim().slice(0, 160) });
        break;
      }
    }
  }
  return hits;
}

// ── Swallowed errors ──

const SWALLOW_ONE_LINE: RegExp[] = [
  /\bcatch\s*(\([^)]*\))?\s*\{\s*\}/, // catch (e) {}
  /\bcatch\s*(\([^)]*\))?\s*\{\s*return\s*(null|undefined|false|\[\]|\{\}|''|""|0)?\s*;?\s*\}/, // catch { return null }
  /\.catch\s*\(\s*(\(\s*\w*\s*\)|\w+)\s*=>\s*(\{\s*\}|null|undefined|false|\[\]|\{\s*\})\s*\)/, // .catch(() => {})
  /^\s*except(\s+[\w.]+(\s+as\s+\w+)?|\s*\([^)]*\))?\s*:\s*(pass|return\s*(None)?|continue)\s*$/, // except: pass
  /^\s*_\s*=\s*err\b/, // go: _ = err
  /\bif\s+err\s*!=\s*nil\s*\{\s*\}/, // go: if err != nil {}
];

/** New catch/except blocks that hide a failure. Multi-line empty blocks are joined first. */
export function scanSwallowedErrors(diff: string): ScanHit[] {
  const hits: ScanHit[] = [];
  const added = addedLines(diff).filter((a) => !TEST_FILE.test(a.file));
  for (let i = 0; i < added.length; i++) {
    const a = added[i];
    let text = a.text;
    const next = added[i + 1];
    const next2 = added[i + 2];
    // "catch (e) {" + "}" or "except X:" + "pass" on consecutive added lines of the same file.
    if (next && next.file === a.file && next.line === a.line + 1) {
      if (/\bcatch\s*(\([^)]*\))?\s*\{\s*$/.test(text) && /^\s*\}/.test(next.text)) text += next.text;
      else if (/\bcatch\s*(\([^)]*\))?\s*\{\s*$/.test(text) && next2 && next2.line === a.line + 2 && /^\s*return\s*(null|undefined|false|\[\]|\{\}|''|""|0)?\s*;?\s*$/.test(next.text) && /^\s*\}/.test(next2.text)) {
        text += next.text + next2.text;
      } else if (/^\s*except\b.*:\s*$/.test(text) && /^\s*(pass|return\s*(None)?|continue)\s*$/.test(next.text)) text = `${text.trimEnd()} ${next.text.trim()}`;
    }
    if (SWALLOW_ONE_LINE.some((re) => re.test(text))) {
      hits.push({ rule: 'swallowed error', file: a.file, line: a.line, text: a.text.trim().slice(0, 160) });
    }
  }
  return hits;
}
