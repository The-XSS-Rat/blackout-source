// Tiny element helpers. No framework: the app re-renders a screen from its state.
// Safe sink: children are always text nodes (never innerHTML), so chat bodies and callsigns cannot inject markup. tests/client/sinks.test.ts keeps it so.
export type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, unknown> | null;

function add(el: Element, kids: Child[]): void {
  for (const k of kids) {
    if (Array.isArray(k)) add(el, k);
    else if (k === null || k === undefined || k === false) continue;
    else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

function setAttrs(el: Element, attrs: Attrs): void {
  if (!attrs) return;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k === 'testid') el.setAttribute('data-testid', String(v));
    else if (k === 'class') el.setAttribute('class', String(v));
    // The CSP (style-src 'self') refuses style attributes; the CSSOM is allowed. Only our own "name:value;" constants come here.
    else if (k === 'style') for (const decl of String(v).split(';')) { const i = decl.indexOf(':'); if (i > 0) (el as HTMLElement | SVGElement).style.setProperty(decl.slice(0, i).trim(), decl.slice(i + 1).trim()); }
    else if (k === 'value' && 'value' in el) (el as HTMLInputElement).value = String(v);
    else if (k === 'checked' && 'checked' in el) (el as HTMLInputElement).checked = Boolean(v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  setAttrs(el, attrs ?? null);
  add(el, kids);
  return el;
}

export function s(tag: string, attrs?: Attrs, ...kids: Child[]): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  setAttrs(el, attrs ?? null);
  add(el, kids);
  return el;
}

/** Replaces an element's children like replaceChildren, but skips null/false entries. */
export function fill(el: Element, ...kids: Child[]): void {
  el.replaceChildren();
  add(el, kids);
}
