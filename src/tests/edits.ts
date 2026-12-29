// Corrections come back as small edits: a model that returns whole files writes every unchanged line
// again and pays for it. An edit that does not fit exactly once is not guessed at.

export interface Edit { path: string; find: string; replace: string }

/** Applies the edits in order. Those whose text is not there exactly once are returned in `missed`. */
export function applyEdits(text: string, edits: Pick<Edit, 'find' | 'replace'>[]): { text: string; missed: string[] } {
  const crlf = text.includes('\r\n');
  let out = text.replaceAll('\r\n', '\n');
  const missed: string[] = [];
  for (const e of edits) {
    const find = e.find.replaceAll('\r\n', '\n');
    const at = find ? out.indexOf(find) : -1;
    if (at < 0 || out.indexOf(find, at + 1) >= 0) { missed.push(e.find.trim().split('\n')[0].slice(0, 80)); continue; }
    out = out.slice(0, at) + e.replace.replaceAll('\r\n', '\n') + out.slice(at + find.length);
  }
  return { text: crlf ? out.replaceAll('\n', '\r\n') : out, missed };
}
