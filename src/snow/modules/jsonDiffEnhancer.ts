import { diffJson } from '../../../../pretty-diff-json/src/diff';
import type {
  DiffNode,
  DiffResult,
  JsonObject,
} from '../../../../pretty-diff-json/src/types';
import { ShadowQuery } from '../../utils/ShadowQuery';

const MARKER = 'data-jdiff';
let scanQueued = false;

export function initJsonDiffEnhancer(): void {
  new MutationObserver(() => {
    if (!scanQueued) {
      scanQueued = true;
      requestAnimationFrame(() => {
        scanQueued = false;
        scan();
      });
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  scan();
}

function scan(): void {
  for (const el of ShadowQuery.findAll('.now-label-value-value')) {
    const marked = el.getAttribute(MARKER);
    if (marked === 'enhanced' || marked === 'dismissed') continue;
    try {
      tryEnhance(el as HTMLElement);
    } catch (err) {
      console.error('[snow] jsonDiffEnhancer: skipped a field', err, el);
    }
  }
}

function tryEnhance(valueEl: HTMLElement): void {
  // Structure inside now-label-value-tabbed shadow root:
  //   <div class="now-label-value-value">
  //     <span style="white-space: pre-line;">{new value}</span>
  //     was
  //     <span class="now-label-value-previous">
  //       <span style="white-space: pre-line;">{old value}</span>
  //     </span>
  //   </div>
  const prevEl = valueEl.querySelector('.now-label-value-previous');
  if (!prevEl) return;

  const newSpan = valueEl.querySelector(
    ':scope > span:not(.now-label-value-previous)',
  );
  if (!newSpan) return;

  const newText = newSpan.textContent?.trim() ?? '';
  const oldInner = prevEl.querySelector('span') ?? prevEl;
  const oldText = oldInner.textContent?.trim() ?? '';

  // SN renders a field with no previous value as the literal text "Empty"
  // rather than "{}" (e.g. a u_variables field going unset -> set). Treat
  // that placeholder as an empty object so the diff still renders, but
  // require at least one side to be real JSON so plain fields that happen
  // to read "X was Empty" (e.g. Assigned to) never match both sides this way.
  const newObj = resolveJsonSide(newText);
  const oldObj = resolveJsonSide(oldText);
  if (
    newObj &&
    oldObj &&
    (looksLikeJsonObj(newText) || looksLikeJsonObj(oldText))
  ) {
    try {
      const result = diffJson(oldObj, newObj);
      enhanceWith(valueEl, (restore) =>
        buildJsonDiffEl(valueEl, result, restore),
      );
    } catch {
      // Schema mismatch (a key changed type) - leave this field as-is.
    }
    return;
  }

  // Not a uvars-style JSON pair. Only step in for genuinely multi-line text
  // fields (description/comments/work-notes style changes) - a short plain
  // value change (status, assignment, etc.) is fine left untouched.
  if (newText.includes('\n') || oldText.includes('\n')) {
    enhanceWith(valueEl, (restore) =>
      buildTextDiffEl(valueEl, oldText, newText, restore),
    );
  }
}

function looksLikeJsonObj(text: string): boolean {
  return text.startsWith('{') && text.endsWith('}') && text.length > 2;
}

function isPlainObj(val: unknown): val is JsonObject {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

const EMPTY_PLACEHOLDER = 'Empty';

function resolveJsonSide(text: string): JsonObject | null {
  if (text === EMPTY_PLACEHOLDER) return {};
  if (!looksLikeJsonObj(text)) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Swaps a field's original "new was old" markup for a diff view, building
// the replacement before touching the DOM or marking the field as handled -
// if `build` throws (unexpected shape), nothing is mutated and the field
// stays eligible for retry on the next scan instead of getting stuck
// half-hidden or permanently skipped.
function enhanceWith(
  valueEl: HTMLElement,
  build: (restore: () => void) => HTMLElement,
): void {
  const savedChildren = Array.from(valueEl.children).map((c) => ({
    el: c as HTMLElement,
    display: (c as HTMLElement).style.display,
  }));
  const savedTexts = Array.from(valueEl.childNodes)
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => ({ node: n as Text, data: (n as Text).data }));

  let diffEl!: HTMLElement;
  const restore = () => {
    valueEl.setAttribute(MARKER, 'dismissed');
    diffEl.remove();
    for (const { el: child, display } of savedChildren)
      child.style.display = display;
    for (const { node, data } of savedTexts) node.data = data;
  };

  diffEl = build(restore);

  valueEl.setAttribute(MARKER, 'enhanced');
  for (const { el: child } of savedChildren) child.style.display = 'none';
  for (const { node } of savedTexts) node.data = '';
  valueEl.prepend(diffEl);
}

// ---------------------------------------------------------------------------
// Theme-adaptive colors - SN doesn't expose stable, well-known CSS custom
// property names we can rely on, and its light/dark toggle may not line up
// with prefers-color-scheme. Instead we read the field's own actual computed
// text color and its nearest non-transparent ancestor background (crossing
// shadow-root boundaries via the host chain), then tint those with
// color-mix() for semantic (added/removed/changed) colors. This tracks
// whatever theme is actually rendering right now, without hardcoding it.
// ---------------------------------------------------------------------------

interface AmbientColors {
  fg: string;
  bg: string;
  border: string;
}

function getAmbientColors(el: Element): AmbientColors {
  const fg = getComputedStyle(el).color || 'CanvasText';

  let current: Element | null = el;
  let bg = '';
  while (current) {
    const c = getComputedStyle(current).backgroundColor;
    if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') {
      bg = c;
      break;
    }
    const parent: Element | null = current.parentElement;
    if (parent) {
      current = parent;
      continue;
    }
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }

  return {
    fg,
    bg: bg || 'Canvas',
    border: `color-mix(in srgb, ${fg} 25%, transparent)`,
  };
}

function tint(base: string, hue: string, pct: number): string {
  return `color-mix(in srgb, ${base} ${100 - pct}%, ${hue} ${pct}%)`;
}

interface SemanticPalette {
  added: { bg: string; fg: string };
  removed: { bg: string; fg: string };
  changed: { bg: string; fg: string };
  neutralFg: string;
  neutralBg: string;
  border: string;
}

function buildPalette(ambient: AmbientColors): SemanticPalette {
  return {
    added: {
      bg: tint(ambient.bg, 'green', 14),
      fg: tint(ambient.fg, 'green', 55),
    },
    removed: {
      bg: tint(ambient.bg, 'red', 14),
      fg: tint(ambient.fg, 'red', 55),
    },
    changed: {
      bg: tint(ambient.bg, 'orange', 14),
      fg: tint(ambient.fg, 'orange', 55),
    },
    neutralFg: ambient.fg,
    neutralBg: ambient.bg,
    border: ambient.border,
  };
}

function buildFooter(
  palette: SemanticPalette,
  restore: () => void,
): HTMLElement {
  const footer = document.createElement('div');
  footer.style.cssText = `text-align:right;padding:2px 8px;font-size:10px;color:${palette.neutralFg};opacity:.7;background:${tint(palette.neutralBg, palette.neutralFg, 4)};border-top:1px solid ${palette.border};cursor:pointer;`;
  footer.textContent = 'show original';
  footer.addEventListener('click', restore);
  return footer;
}

// ---------------------------------------------------------------------------
// JSON (uvars) diff rendering - structured key/value table
// ---------------------------------------------------------------------------

function buildJsonDiffEl(
  valueEl: HTMLElement,
  result: DiffResult,
  restore: () => void,
): HTMLElement {
  const palette = buildPalette(getAmbientColors(valueEl));

  const wrap = document.createElement('div');
  wrap.style.cssText = `font-family:monospace;font-size:12px;border:1px solid ${palette.border};border-radius:4px;overflow:hidden;margin:2px 0 4px;color:${palette.neutralFg};background:${palette.neutralBg};`;

  const tbl = document.createElement('table');
  tbl.style.cssText = 'width:100%;border-collapse:collapse;';

  const changed = result.nodes.filter((n) => n.type !== 'unchanged');
  const unchangedNodes = result.nodes.filter((n) => n.type === 'unchanged');

  if (changed.length === 0) {
    const row = tbl.insertRow();
    const td = row.insertCell();
    td.colSpan = 3;
    td.style.cssText = `padding:4px 8px;color:${palette.neutralFg};opacity:.7;font-style:italic;`;
    td.textContent = 'No changes detected';
  } else {
    for (const node of changed) appendJsonRows(node, tbl, 0, palette);
  }

  if (unchangedNodes.length > 0) {
    const toggleRow = tbl.insertRow();
    const td = toggleRow.insertCell();
    td.colSpan = 3;
    td.style.cssText = `padding:3px 8px;color:${palette.neutralFg};opacity:.7;font-size:11px;cursor:pointer;user-select:none;background:${tint(palette.neutralBg, palette.neutralFg, 4)};border-top:1px solid ${palette.border};`;

    const label = (open: boolean) =>
      `${open ? '▼' : '▶'} ${unchangedNodes.length} unchanged field${unchangedNodes.length !== 1 ? 's' : ''}`;
    td.textContent = label(false);

    let open = false;
    const hiddenRows: HTMLTableRowElement[] = [];
    td.addEventListener('click', () => {
      open = !open;
      td.textContent = label(open);
      if (hiddenRows.length === 0) {
        for (const node of unchangedNodes)
          hiddenRows.push(...appendJsonRows(node, tbl, 0, palette));
      } else {
        for (const r of hiddenRows) r.style.display = open ? '' : 'none';
      }
    });
  }

  wrap.appendChild(tbl);
  wrap.appendChild(buildFooter(palette, restore));
  return wrap;
}

function appendJsonRows(
  node: DiffNode,
  tbl: HTMLTableElement,
  depth: number,
  palette: SemanticPalette,
): HTMLTableRowElement[] {
  const rows: HTMLTableRowElement[] = [];
  const row = tbl.insertRow();
  rows.push(row);

  const variant =
    node.type === 'added'
      ? { bg: palette.added.bg, fg: palette.added.fg, prefix: '+' }
      : node.type === 'removed'
        ? { bg: palette.removed.bg, fg: palette.removed.fg, prefix: '−' }
        : node.type === 'changed'
          ? { bg: palette.changed.bg, fg: palette.changed.fg, prefix: '~' }
          : { bg: 'transparent', fg: palette.neutralFg, prefix: ' ' };

  row.style.backgroundColor = variant.bg;

  const prefixCell = row.insertCell();
  prefixCell.style.cssText = `width:16px;padding:2px 6px;color:${variant.fg};font-weight:bold;vertical-align:top;`;
  prefixCell.textContent = variant.prefix;

  const keyCell = row.insertCell();
  keyCell.style.cssText = `padding:2px 4px;padding-left:${4 + depth * 12}px;color:${palette.neutralFg};white-space:nowrap;vertical-align:top;`;
  keyCell.textContent = node.key;

  const valCell = row.insertCell();
  valCell.style.cssText =
    'padding:2px 8px;word-break:break-all;vertical-align:top;';

  if ('children' in node) {
    valCell.style.color = palette.neutralFg;
    valCell.style.opacity = '.7';
    valCell.textContent = `{ ${node.children.length} field${node.children.length !== 1 ? 's' : ''} }`;
    for (const child of node.children)
      rows.push(...appendJsonRows(child, tbl, depth + 1, palette));
  } else if (node.type === 'changed') {
    const oldSpan = document.createElement('span');
    oldSpan.style.cssText = `text-decoration:line-through;color:${palette.removed.fg};margin-right:2px;`;
    oldSpan.textContent = formatVal(
      'oldValue' in node ? node.oldValue : undefined,
    );
    const newSpan = document.createElement('span');
    newSpan.style.color = palette.added.fg;
    newSpan.textContent = formatVal(
      'newValue' in node ? node.newValue : undefined,
    );
    valCell.append(oldSpan, ' → ', newSpan);
  } else {
    const v =
      'newValue' in node
        ? node.newValue
        : 'oldValue' in node
          ? node.oldValue
          : undefined;
    valCell.textContent = formatVal(v);
    valCell.style.color = variant.fg;
  }

  return rows;
}

function formatVal(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'string')
    return val.length > 100 ? `"${val.slice(0, 97)}…"` : `"${val}"`;
  return JSON.stringify(val) ?? 'null';
}

// ---------------------------------------------------------------------------
// Multi-line text diff rendering - git-style line diff with inline
// word-level highlighting on replaced lines
// ---------------------------------------------------------------------------

interface DiffOp {
  type: 'equal' | 'add' | 'remove';
  items: string[];
}

function diffArrays(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from(
    { length: n + 1 },
    () => new Uint32Array(m + 1),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: DiffOp[] = [];
  const push = (type: DiffOp['type'], item: string) => {
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.items.push(item);
    else ops.push({ type, items: [item] });
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push('equal', a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push('remove', a[i]);
      i++;
    } else {
      push('add', b[j]);
      j++;
    }
  }
  while (i < n) {
    push('remove', a[i]);
    i++;
  }
  while (j < m) {
    push('add', b[j]);
    j++;
  }
  return ops;
}

function tokenizeWords(line: string): string[] {
  return line.split(/(\s+)/).filter((t) => t.length > 0);
}

function buildTextDiffEl(
  valueEl: HTMLElement,
  oldText: string,
  newText: string,
  restore: () => void,
): HTMLElement {
  const palette = buildPalette(getAmbientColors(valueEl));

  const wrap = document.createElement('div');
  wrap.style.cssText = `font-family:monospace;font-size:12px;line-height:1.5;border:1px solid ${palette.border};border-radius:4px;overflow:hidden;margin:2px 0 4px;background:${palette.neutralBg};color:${palette.neutralFg};`;

  const body = document.createElement('div');
  body.style.cssText =
    'padding:4px 0;white-space:pre-wrap;word-break:break-word;';

  const lineOps = diffArrays(oldText.split('\n'), newText.split('\n'));

  for (let idx = 0; idx < lineOps.length; idx++) {
    const op = lineOps[idx];

    if (op.type === 'equal') {
      for (const line of op.items)
        body.appendChild(
          buildLineRow(' ', line, palette.neutralFg, 'transparent'),
        );
      continue;
    }

    if (op.type === 'remove') {
      const next = lineOps[idx + 1];
      if (next && next.type === 'add') {
        // Adjacent remove+add = a replace block. Pair lines 1:1 for
        // word-level highlighting; any extra lines on either side render
        // as plain added/removed lines.
        const removedLines = op.items;
        const addedLines = next.items;
        const pairCount = Math.min(removedLines.length, addedLines.length);
        for (let k = 0; k < pairCount; k++)
          body.appendChild(
            buildWordDiffRow(removedLines[k], addedLines[k], palette),
          );
        for (let k = pairCount; k < removedLines.length; k++)
          body.appendChild(
            buildLineRow(
              '-',
              removedLines[k],
              palette.removed.fg,
              palette.removed.bg,
            ),
          );
        for (let k = pairCount; k < addedLines.length; k++)
          body.appendChild(
            buildLineRow(
              '+',
              addedLines[k],
              palette.added.fg,
              palette.added.bg,
            ),
          );
        idx++; // consumed the paired 'add' op
        continue;
      }
      for (const line of op.items)
        body.appendChild(
          buildLineRow('-', line, palette.removed.fg, palette.removed.bg),
        );
      continue;
    }

    // pure 'add' with no preceding remove to pair against
    for (const line of op.items)
      body.appendChild(
        buildLineRow('+', line, palette.added.fg, palette.added.bg),
      );
  }

  wrap.appendChild(body);
  wrap.appendChild(buildFooter(palette, restore));
  return wrap;
}

function buildLineRow(
  marker: string,
  text: string,
  fg: string,
  bg: string,
): HTMLElement {
  const row = document.createElement('div');
  row.style.cssText = `display:flex;background:${bg};`;

  const gutter = document.createElement('span');
  gutter.style.cssText = `flex:none;width:18px;text-align:center;color:${fg};opacity:.75;user-select:none;`;
  gutter.textContent = marker;

  const content = document.createElement('span');
  content.style.cssText = `flex:1;padding:0 6px;color:${fg};`;
  content.textContent = text.length ? text : ' ';

  row.append(gutter, content);
  return row;
}

function buildWordDiffRow(
  oldLine: string,
  newLine: string,
  palette: SemanticPalette,
): HTMLElement {
  const container = document.createElement('div');
  const wordOps = diffArrays(tokenizeWords(oldLine), tokenizeWords(newLine));

  const oldRow = document.createElement('div');
  oldRow.style.cssText = `display:flex;background:${palette.removed.bg};`;
  const oldGutter = document.createElement('span');
  oldGutter.style.cssText = `flex:none;width:18px;text-align:center;color:${palette.removed.fg};opacity:.75;user-select:none;`;
  oldGutter.textContent = '-';
  const oldContent = document.createElement('span');
  oldContent.style.cssText = 'flex:1;padding:0 6px;';
  for (const op of wordOps) {
    if (op.type === 'add') continue;
    const span = document.createElement('span');
    if (op.type === 'remove') {
      span.style.cssText = `background:${tint(palette.removed.bg, palette.removed.fg, 35)};color:${palette.removed.fg};text-decoration:line-through;border-radius:2px;`;
    } else {
      span.style.color = palette.neutralFg;
    }
    span.textContent = op.items.join('');
    oldContent.appendChild(span);
  }
  oldRow.append(oldGutter, oldContent);

  const newRow = document.createElement('div');
  newRow.style.cssText = `display:flex;background:${palette.added.bg};`;
  const newGutter = document.createElement('span');
  newGutter.style.cssText = `flex:none;width:18px;text-align:center;color:${palette.added.fg};opacity:.75;user-select:none;`;
  newGutter.textContent = '+';
  const newContent = document.createElement('span');
  newContent.style.cssText = 'flex:1;padding:0 6px;';
  for (const op of wordOps) {
    if (op.type === 'remove') continue;
    const span = document.createElement('span');
    if (op.type === 'add') {
      span.style.cssText = `background:${tint(palette.added.bg, palette.added.fg, 35)};color:${palette.added.fg};font-weight:600;border-radius:2px;`;
    } else {
      span.style.color = palette.neutralFg;
    }
    span.textContent = op.items.join('');
    newContent.appendChild(span);
  }
  newRow.append(newGutter, newContent);

  container.append(oldRow, newRow);
  return container;
}
