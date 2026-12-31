// What a person sees at once and a test of behaviour does not: a picture that runs out of the screen
// or is squeezed, a text cut off by its box, a button nobody can reach (2026-12-29: a deleted style
// rule let a share picture run over its screen while every test passed). Runs inside the page.

export interface LayoutFault { sure: boolean; text: string }

/**
 * Only partly cut things count: what is wholly outside is usually a closed drawer or the next slide.
 * Anything that moves, scrolls, or is shortened on purpose (ellipsis, line clamp) is left alone.
 */
export function layoutFaults(): LayoutFault[] {
  const W = document.documentElement.clientWidth;
  const H = document.documentElement.clientHeight;
  const out = new Map<string, LayoutFault>();
  const add = (sure: boolean, text: string) => { if (out.size < 12) out.set(text, { sure, text }); };
  const moving = new Set<Element>();
  for (const a of document.getAnimations()) { const e = (a.effect as KeyframeEffect | null)?.target; if (e && a.playState === 'running') moving.add(e); }
  const css = new Map<Element, CSSStyleDeclaration>();
  const cs = (e: Element) => { let s = css.get(e); if (!s) css.set(e, (s = getComputedStyle(e))); return s; };
  const up = (e: Element): Element[] => { const l: Element[] = []; for (let x: Element | null = e; x; x = x.parentElement) l.push(x); return l; };
  const shown = (line: Element[]) => line.every((x) => { const s = cs(x); return s.display !== 'none' && Number(s.opacity) > 0.05; }) && cs(line[0]).visibility === 'visible';
  const rootScrollsY = document.documentElement.scrollHeight > H + 1 && ![document.documentElement, document.body].some((e) => /hidden|clip/.test(cs(e).overflowY));

  /**
   * How far a box is cut by its frame or the screen; undefined = not cut, or on purpose. `own`: it could
   * never fit there. A box that would fit but stands half outside may be the next slide peeking in.
   */
  const cutBy = (line: Element[], r: DOMRect, text: boolean): { x: number; y: number; by: string; own: boolean } | undefined => {
    if (r.width < 1 || r.height < 1 || line.some((x) => moving.has(x))) return undefined;
    let fixed = false;
    let [freeX, freeY] = [false, false];
    const worst = { x: 0, y: 0, by: '', own: false };
    // What an inner frame hides is not cut a second time by an outer one.
    const v = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    const against = (f: { left: number; right: number; top: number; bottom: number }, x: boolean, y: boolean, by: string, itself = false): boolean => {
      // Wholly outside the frame: hidden on purpose, whatever the other frames say.
      if ((x && (r.right <= f.left + 1 || r.left >= f.right - 1)) || (y && (r.bottom <= f.top + 1 || r.top >= f.bottom - 1))) return false;
      const cx = x ? Math.max(f.left - v.left, v.right - f.right, 0) : 0;
      const cy = y ? Math.max(f.top - v.top, v.bottom - f.bottom, 0) : 0;
      if (x) { v.left = Math.max(v.left, f.left); v.right = Math.min(v.right, f.right); }
      if (y) { v.top = Math.max(v.top, f.top); v.bottom = Math.min(v.bottom, f.bottom); }
      if (cx > 2 || cy > 2) {
        worst.by = by;
        worst.own ||= itself || (cx > 2 && r.width > f.right - f.left + 2) || (cy > 2 && r.height > f.bottom - f.top + 2);
      }
      worst.x = Math.max(cx, worst.x);
      worst.y = Math.max(cy, worst.y);
      return true;
    };
    for (const [i, e] of line.entries()) {
      const s = cs(e);
      if (text && (s.textOverflow === 'ellipsis' || (s.webkitLineClamp && s.webkitLineClamp !== 'none'))) return undefined;
      if (e === document.body || e === document.documentElement) break;
      if (i > 0 || text) {
        const box = e.getBoundingClientRect();
        if (/auto|scroll/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 1) freeX = true;
        if (/auto|scroll/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 1) freeY = true;
        const [x, y] = [!freeX && /hidden|clip/.test(s.overflowX), !freeY && /hidden|clip/.test(s.overflowY)];
        if (x || y) {
          if (box.width < 8 || box.height < 8) return undefined; // folded away, or text for screen readers only
          if (!against(box, x, y, 'frame', i === 0)) return undefined;
        }
      }
      if (s.position === 'fixed') { fixed = true; break; }
    }
    if (!against({ left: 0, right: W, top: 0, bottom: H }, !freeX, !freeY && (fixed || !rootScrollsY), 'screen')) return undefined;
    return worst.x > 2 || worst.y > 2 ? worst : undefined;
  };
  const label = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 40);
  const px = (n: number) => `${Math.round(n)} px`;

  for (const img of document.querySelectorAll('img')) {
    const line = up(img);
    const r = img.getBoundingClientRect();
    if (r.width < 24 || r.height < 24 || !shown(line) || !img.naturalWidth) continue;
    const name = label(img.alt || (img.currentSrc || img.src).split(/[?#]/)[0].split('/').pop()!.slice(-40)) || 'img';
    const s = cs(img);
    // Backgrounds are laid out over their frame on purpose; alt="" is how a page says "only decoration".
    const backdrop = img.getAttribute('alt') === '' || line.some((x) => x.getAttribute('aria-hidden') === 'true') || (!img.alt && /absolute|fixed/.test(s.position));
    const [bw, bh] = [img.offsetWidth, img.offsetHeight];
    const squeezed = Math.abs(bw / bh / (img.naturalWidth / img.naturalHeight) - 1);
    if (s.objectFit === 'fill' && squeezed > 0.05 && bh && !/\.svg$|^data:image\/svg/.test((img.currentSrc || img.src).split(/[?#]/)[0])) add(!backdrop, `picture "${name}" is squeezed out of shape`);
    const c = backdrop ? undefined : cutBy(line, r, false);
    if (c) add((c.by === 'screen' || (c.own && r.width > W + 2)) && (c.x > r.width * 0.08 || c.y > r.height * 0.08), `picture "${name}" is cut by the ${c.by} (${px(Math.max(c.x, c.y))} of it cannot be seen)`);
  }

  const told = new Set<Element>();
  for (const b of document.querySelectorAll('button, a[href], input, select, textarea, [role=button]')) {
    const line = up(b);
    const r = b.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || !shown(line) || cs(b).display === 'inline') continue;
    const c = cutBy(line, r, false);
    if (!c || (c.x <= r.width / 4 && c.y <= r.height / 4)) continue;
    told.add(b);
    add(c.by === 'screen', `control "${label(b.getAttribute('aria-label') || (b as HTMLElement).innerText || b.id || b.tagName)}" is partly out of reach, cut by the ${c.by}`);
  }
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = 0; n < 3_000 && walk.nextNode(); n++) {
    const t = walk.currentNode;
    const e = t.parentElement;
    if (!e || !t.textContent!.trim() || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION|TEXTAREA)$/.test(e.tagName)) continue;
    const line = up(e);
    if (line.some((x) => x.getAttribute('aria-hidden') === 'true') || line.some((x) => told.has(x)) || !shown(line)) continue;
    range.selectNodeContents(t);
    const r = range.getBoundingClientRect();
    const c = cutBy(line, r, true);
    if (!c) continue;
    const size = parseFloat(cs(e).fontSize) || 16;
    const what = label(t.textContent!);
    // Letters stand a little out of a tight line; a long text cut below is often a "read more".
    if (c.x > 3) add(c.own || c.by === 'screen', `text "${what}" is cut at the side by the ${c.by} (${px(c.x)})`);
    else if (c.y > Math.max(6, size * 0.4)) add(r.height < size * 2 && (c.own || c.by === 'screen'), `text "${what}" is cut above or below by the ${c.by} (${px(c.y)})`);
  }
  return [...out.values()];
}

/** The words a person sees at once, without scrolling, and the place that holds most of them. Runs inside the page. */
export function textLoad(allow: string[]): { n: number; from: string } {
  const [W, H] = [document.documentElement.clientWidth, document.documentElement.clientHeight];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const per = new Map<Element, number>();
  let n = 0;
  for (let t = walk.nextNode(); t; t = walk.nextNode()) {
    const e = t.parentElement;
    const words = (t.nodeValue ?? '').match(/[\p{L}\p{N}][\p{L}\p{N}'’.,-]*/gu)?.length ?? 0;
    if (!e || !words || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA|OPTION)$/.test(e.tagName)) continue;
    if (allow.some((a) => { try { return e.closest(a); } catch { return false; } })) continue;
    if (!e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const range = document.createRange();
    range.selectNodeContents(t);
    const r = range.getBoundingClientRect();
    // Text kept for screen readers is a pixel wide; text further down is not read at once.
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.left >= W || r.top >= H) continue;
    // A long text counts with the lines that are on the screen.
    const lines = [...range.getClientRects()].filter((l) => l.width >= 1 && l.height >= 1);
    const inside = lines.filter((l) => l.bottom > 0 && l.top < H && l.right > 0 && l.left < W);
    const seen = inside.reduce((sum, l) => sum + Math.min(l.right, W) - Math.max(l.left, 0), 0);
    const read = Math.round(words * (seen / (lines.reduce((sum, l) => sum + l.width, 0) || 1)));
    n += read;
    per.set(e, (per.get(e) ?? 0) + read);
  }
  const most = [...per].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { n, from: (most?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) };
}
