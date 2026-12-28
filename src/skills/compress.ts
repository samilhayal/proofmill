// Token estimate and cutting a method note to a budget by whole sections. No model is called.

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export interface Section {
  heading: string;
  body: string;
}

export function splitSections(md: string): Section[] {
  const sections: Section[] = [];
  let current: Section = { heading: '', body: '' };
  let inFence = false;
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && /^#{1,6} /.test(line)) {
      if (current.heading || current.body.trim()) sections.push(current);
      current = { heading: line, body: '' };
    } else {
      current.body += line + '\n';
    }
  }
  if (current.heading || current.body.trim()) sections.push(current);
  return sections;
}

/**
 * Fits a skill into a token budget: whole sections in order until the budget is reached.
 * A large skill keeps its opening (purpose and core rules) rather than being cut mid-sentence.
 */
export function fitToBudget(md: string, maxTokens: number): { text: string; truncated: boolean; omitted: number } {
  if (estimateTokens(md) <= maxTokens) return { text: md, truncated: false, omitted: 0 };
  const sections = splitSections(md);
  const kept: string[] = [];
  let used = 0;
  let i = 0;
  for (; i < sections.length; i++) {
    const s = (sections[i].heading ? sections[i].heading + '\n' : '') + sections[i].body;
    const t = estimateTokens(s);
    if (used + t > maxTokens) {
      if (kept.length === 0) kept.push(s.slice(0, maxTokens * 4));
      break;
    }
    kept.push(s);
    used += t;
  }
  const omitted = sections.length - kept.length;
  return { text: kept.join('').trimEnd() + `\n[skill truncated: ${omitted} section(s) omitted]\n`, truncated: true, omitted };
}
