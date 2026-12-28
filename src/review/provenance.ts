// Producer-blind review. Self-preference grows with how well a
// judge recognises its own output, and a family judge is lenient with a sibling. The pack a
// reviewer sees must not say who wrote the change: model and vendor names, agent signatures and
// commit trailers in added lines are replaced by a neutral marker.
//
// Only comment-like and trailer-like added lines are touched; code identifiers stay as written
// (a client library named "openai" is part of the change, not a signature).

const MODEL_WORDS = [
  'claude', 'anthropic', 'opus', 'sonnet', 'haiku', 'fable',
  'openai', 'chatgpt', 'gpt-?\\d[\\w.-]*', 'codex', 'o\\d-(?:mini|pro)',
  'gemini', 'bard', 'antigravity', 'agy', 'google deepmind',
  'copilot', 'cursor', 'llama', 'mistral', 'deepseek', 'qwen', 'grok',
];
const MODEL_RE = new RegExp(`\\b(?:${MODEL_WORDS.join('|')})\\b`, 'gi');

const SIGNATURE_LINES = [
  /co-authored-by:.*$/i,
  /generated (?:with|by) .*$/i,
  /🤖.*$/u,
  /written by (?:an? )?(?:ai|assistant|model|agent)\b.*$/i,
  /\b(?:as an ai|ai[- ]generated|llm[- ]generated)\b.*$/i,
];

/** Comment start in common languages; only text after it is scrubbed. */
const COMMENT = /(\/\/|\/\*|^\s*\*|#(?!\[)|<!--|^\s*--\s|""")/;

export interface ScrubResult {
  text: string;
  count: number;
}

/** Replaces producer identity in the comment parts of added diff lines and in trailers. */
export function scrubProvenance(diff: string): ScrubResult {
  let count = 0;
  const out = diff.split('\n').map((line) => {
    if (!line.startsWith('+') || line.startsWith('+++')) return line;
    const body = line.slice(1);
    const m = body.match(COMMENT);
    if (!m || m.index === undefined) return line;
    const head = body.slice(0, m.index);
    let tail = body.slice(m.index);
    for (const re of SIGNATURE_LINES) {
      if (re.test(tail)) {
        tail = tail.replace(re, '[signature removed]');
        count++;
      }
    }
    tail = tail.replace(MODEL_RE, () => {
      count++;
      return '[model]';
    });
    return `+${head}${tail}`;
  });
  return { text: out.join('\n'), count };
}
