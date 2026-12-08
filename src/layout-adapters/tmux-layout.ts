/**
 * Pure model of tmux window layouts: parsing (the checksummed legacy string,
 * including the floating-pane section tmux 3.7 appends, and tmux 3.8's JSON
 * form), checksummed serialization, tmux's own split and close reflow,
 * managed-region resolution, and the region subtree rewrite.
 * Nothing here performs I/O; the tmux adapter and the test simulator share it.
 */

import type { PaneCell } from "../layout-core";

/** `row` is tmux's left-right `{}` split; `column` is top-bottom `[]`. */
export type SplitKind = "row" | "column";

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PaneNode extends Rect {
  readonly kind: "pane";
  readonly paneId: string;
}

export interface SplitNode extends Rect {
  readonly kind: SplitKind;
  readonly children: readonly LayoutNode[];
}

export type LayoutNode = PaneNode | SplitNode;

export interface FloatingPane extends Rect {
  readonly paneId: string;
}

export interface ParsedLayout {
  readonly format: "legacy" | "json";
  /** Tiled panes only; floating panes are lifted out into `floating`. */
  readonly root: LayoutNode;
  readonly floating: readonly FloatingPane[];
  /** The four-hex checksum prefix of a legacy string. */
  readonly checksum?: string;
}

export class LayoutParseError extends Error {}

const MAX_LAYOUT_LENGTH = 64 * 1024;
const MAX_DEPTH = 64;
const MAX_PANES = 512;
const MAX_EXTENT = 10_000;

// ---------------------------------------------------------------------------
// Checksum and legacy serialization
// ---------------------------------------------------------------------------

/** tmux's 16-bit rotate-and-add layout checksum (layout-custom.c). */
export function layoutChecksum(body: string): string {
  let csum = 0;
  for (let index = 0; index < body.length; index += 1) {
    csum = ((csum >> 1) + ((csum & 1) << 15)) & 0xffff;
    csum = (csum + body.charCodeAt(index)) & 0xffff;
  }
  return csum.toString(16).padStart(4, "0");
}

function paneNumber(paneId: string): string {
  const match = /^%(\d+)$/.exec(paneId);
  if (match === null) throw new LayoutParseError("invalid pane id");
  return match[1]!;
}

function serializeBody(node: LayoutNode): string {
  const head = `${node.w}x${node.h},${node.x},${node.y}`;
  if (node.kind === "pane") return `${head},${paneNumber(node.paneId)}`;
  const inner = node.children.map(serializeBody).join(",");
  return node.kind === "row" ? `${head}{${inner}}` : `${head}[${inner}]`;
}

/** Serialize to the checksummed legacy form every supported tmux accepts. */
export function serializeLayout(root: LayoutNode): string {
  const body = serializeBody(root);
  return `${layoutChecksum(body)},${body}`;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function extent(value: unknown, min = 0): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > MAX_EXTENT
  ) {
    throw new LayoutParseError("invalid layout extent");
  }
  return value;
}

/** Floating panes may be dragged partly off-window, so offsets are signed. */
function offset(value: unknown): number {
  return extent(value, -MAX_EXTENT);
}

class LegacyReader {
  index = 0;
  panes = 0;

  constructor(readonly text: string) {}

  private read(pattern: RegExp): string {
    const match = pattern.exec(this.text.slice(this.index));
    if (match === null) throw new LayoutParseError("expected a number");
    this.index += match[0].length;
    return match[0];
  }

  number(): number {
    return extent(Number(this.read(/^\d{1,5}/)));
  }

  signed(): number {
    return offset(Number(this.read(/^-?\d{1,5}/)));
  }

  /** Pane ids are tmux's unbounded counter, not a cell extent. */
  paneId(): string {
    return `%${Number(this.read(/^\d{1,9}/))}`;
  }

  expect(char: string): void {
    if (this.text[this.index] !== char) {
      throw new LayoutParseError("unexpected layout character");
    }
    this.index += 1;
  }

  cell(depth: number): LayoutNode {
    if (depth > MAX_DEPTH) throw new LayoutParseError("layout too deep");
    const w = this.number();
    this.expect("x");
    const h = this.number();
    this.expect(",");
    const x = this.number();
    this.expect(",");
    const y = this.number();
    const next = this.text[this.index];
    if (next === "{" || next === "[") {
      this.index += 1;
      const children: LayoutNode[] = [this.cell(depth + 1)];
      while (this.text[this.index] === ",") {
        this.index += 1;
        children.push(this.cell(depth + 1));
      }
      this.expect(next === "{" ? "}" : "]");
      const kind: SplitKind = next === "{" ? "row" : "column";
      return { kind, x, y, w, h, children };
    }
    this.expect(",");
    if ((this.panes += 1) > MAX_PANES) {
      throw new LayoutParseError("too many panes");
    }
    return { kind: "pane", x, y, w, h, paneId: this.paneId() };
  }

  /** One floating pane in tmux 3.7's `<...>` section: `WxH,X,Y,ID`. */
  floating(): FloatingPane {
    const w = this.number();
    this.expect("x");
    const h = this.number();
    this.expect(",");
    const x = this.signed();
    this.expect(",");
    const y = this.signed();
    this.expect(",");
    if ((this.panes += 1) > MAX_PANES) {
      throw new LayoutParseError("too many panes");
    }
    return { paneId: this.paneId(), x, y, w, h };
  }
}

function parseLegacy(text: string): ParsedLayout {
  const match = /^([0-9a-f]{4}),/.exec(text);
  if (match === null) throw new LayoutParseError("missing layout checksum");
  const body = text.slice(5);
  if (layoutChecksum(body) !== match[1]) {
    throw new LayoutParseError("layout checksum mismatch");
  }
  const reader = new LegacyReader(body);
  const root = reader.cell(0);
  // tmux 3.7 appends floating panes after the tiled tree as `<cell,cell>`.
  const floating: FloatingPane[] = [];
  if (body[reader.index] === "<") {
    do {
      reader.index += 1;
      floating.push(reader.floating());
    } while (body[reader.index] === ",");
    reader.expect(">");
  }
  if (reader.index !== body.length) {
    throw new LayoutParseError("trailing layout characters");
  }
  return { format: "legacy", root, floating, checksum: match[1]! };
}

interface JsonState {
  panes: number;
  floating: FloatingPane[];
}

function jsonRect(value: Record<string, unknown>): Rect {
  return {
    x: extent(value["x"]),
    y: extent(value["y"]),
    w: extent(value["w"]),
    h: extent(value["h"]),
  };
}

function jsonNode(
  value: unknown,
  depth: number,
  state: JsonState,
): LayoutNode | undefined {
  if (depth > MAX_DEPTH) throw new LayoutParseError("layout too deep");
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LayoutParseError("invalid layout node");
  }
  const record = value as Record<string, unknown>;
  if (record["t"] === "p") {
    const paneId = record["I"];
    if (typeof paneId !== "string" || !/^%\d{1,9}$/.test(paneId)) {
      throw new LayoutParseError("invalid pane id");
    }
    if ((state.panes += 1) > MAX_PANES) {
      throw new LayoutParseError("too many panes");
    }
    // Floating panes carry a z-order and are not part of the tiling.
    if ("z" in record) {
      state.floating.push({
        paneId,
        x: offset(record["x"]),
        y: offset(record["y"]),
        w: extent(record["w"]),
        h: extent(record["h"]),
      });
      return undefined;
    }
    return { kind: "pane", paneId, ...jsonRect(record) };
  }
  if (record["t"] !== "h" && record["t"] !== "v") {
    throw new LayoutParseError("invalid layout node type");
  }
  const raw = record["c"];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new LayoutParseError("invalid layout children");
  }
  const children = raw.flatMap((child) => {
    const node = jsonNode(child, depth + 1, state);
    return node === undefined ? [] : [node];
  });
  if (children.length === 0) return undefined;
  // Lifting floating panes out can leave a split with a single child.
  if (children.length === 1) return children[0];
  const kind = record["t"] === "h" ? "row" : "column";
  return { kind, ...jsonRect(record), children };
}

function parseJson(text: string): ParsedLayout {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parse error message would echo layout text; report a closed code.
    throw new LayoutParseError("invalid layout JSON");
  }
  if (
    typeof value !== "object" ||
    value === null ||
    (value as Record<string, unknown>)["V"] !== 2
  ) {
    throw new LayoutParseError("unsupported layout version");
  }
  const state: JsonState = { panes: 0, floating: [] };
  const root = jsonNode((value as Record<string, unknown>)["L"], 0, state);
  if (root === undefined) throw new LayoutParseError("no tiled panes");
  return { format: "json", root, floating: state.floating };
}

/** Parse a `window_layout` value. Throws `LayoutParseError` when malformed. */
export function parseLayout(text: string): ParsedLayout {
  if (text.length === 0 || text.length > MAX_LAYOUT_LENGTH) {
    throw new LayoutParseError("invalid layout length");
  }
  const parsed = text.startsWith("{") ? parseJson(text) : parseLegacy(text);
  if (!layoutConsistent(parsed.root)) {
    throw new LayoutParseError("inconsistent layout geometry");
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

/** tmux's layout_check: children tile their split with one-cell borders. */
export function layoutConsistent(node: LayoutNode): boolean {
  if (node.kind === "pane") return node.w > 0 && node.h > 0;
  let offset = node.kind === "row" ? node.x : node.y;
  for (const child of node.children) {
    const along = node.kind === "row" ? child.x : child.y;
    const across =
      node.kind === "row"
        ? child.h === node.h && child.y === node.y
        : child.w === node.w && child.x === node.x;
    if (along !== offset || !across || !layoutConsistent(child)) return false;
    offset += (node.kind === "row" ? child.w : child.h) + 1;
  }
  const end = node.kind === "row" ? node.x + node.w : node.y + node.h;
  return offset - 1 === end;
}

/** Leaves in depth-first order, which is how tmux assigns panes to cells. */
export function layoutPanes(node: LayoutNode): PaneNode[] {
  return node.kind === "pane" ? [node] : node.children.flatMap(layoutPanes);
}

/** Structure and pane identity only; sizes are ignored. */
export function sameSkeleton(a: LayoutNode, b: LayoutNode): boolean {
  if (a.kind === "pane" || b.kind === "pane") {
    return a.kind === "pane" && b.kind === "pane" && a.paneId === b.paneId;
  }
  return (
    a.kind === b.kind &&
    a.children.length === b.children.length &&
    a.children.every((child, index) => sameSkeleton(child, b.children[index]!))
  );
}

function withRect(node: LayoutNode, { x, y, w, h }: Rect): LayoutNode {
  return { ...node, x, y, w, h };
}

/** Recompute child offsets from sizes, as tmux's layout_fix_offsets does. */
export function fixOffsets(node: LayoutNode, x = 0, y = 0): LayoutNode {
  if (node.kind === "pane") return { ...node, x, y };
  let offset = node.kind === "row" ? x : y;
  const children = node.children.map((child) => {
    const placed =
      node.kind === "row"
        ? fixOffsets(child, offset, y)
        : fixOffsets(child, x, offset);
    offset += (node.kind === "row" ? child.w : child.h) + 1;
    return placed;
  });
  return { ...node, x, y, children };
}

/** tmux's layout_resize_adjust: grow or shrink a cell along one axis. */
function resizeAdjust(
  node: LayoutNode,
  axis: SplitKind,
  change: number,
): LayoutNode {
  const size = axis === "row" ? { w: node.w + change } : { h: node.h + change };
  if (node.kind === "pane") return { ...node, ...size };
  if (node.kind !== axis) {
    return {
      ...node,
      ...size,
      children: node.children.map((child) => resizeAdjust(child, axis, change)),
    };
  }
  const children = [...node.children];
  let left = change;
  let guard = 0;
  while (left !== 0 && guard < MAX_EXTENT * 4) {
    guard += 1;
    for (let index = 0; index < children.length && left !== 0; index += 1) {
      const child = children[index]!;
      if (left > 0) {
        children[index] = resizeAdjust(child, axis, 1);
        left -= 1;
      } else if ((axis === "row" ? child.w : child.h) > 1) {
        children[index] = resizeAdjust(child, axis, -1);
        left += 1;
      }
    }
  }
  return { ...node, ...size, children };
}

function locate(node: LayoutNode, paneId: string): number[] | undefined {
  if (node.kind === "pane") return node.paneId === paneId ? [] : undefined;
  for (let index = 0; index < node.children.length; index += 1) {
    const path = locate(node.children[index]!, paneId);
    if (path !== undefined) return [index, ...path];
  }
  return undefined;
}

/**
 * Which neighbour receives a closed cell's space. layout_destroy_cell gives
 * it to the previous cell (the next one for a first child) through tmux
 * 3.7c; tmux 3.8 calls layout_cell_get_neighbour, which prefers the next
 * cell (the previous one for a last child).
 */
export type CloseReflow = "previous" | "next";

function removeAt(
  node: SplitNode,
  path: readonly number[],
  reflow: CloseReflow,
): LayoutNode {
  const [index, ...rest] = path as [number, ...number[]];
  const children = [...node.children];
  if (rest.length > 0) {
    children[index] = removeAt(children[index] as SplitNode, rest, reflow);
    return { ...node, children };
  }
  const gone = children[index]!;
  const last = children.length - 1;
  const other =
    reflow === "previous"
      ? index === 0
        ? 1
        : index - 1
      : index === last
        ? index - 1
        : index + 1;
  const freed = (node.kind === "row" ? gone.w : gone.h) + 1;
  children[other] = resizeAdjust(children[other]!, node.kind, freed);
  children.splice(index, 1);
  return children.length === 1
    ? withRect(children[0]!, node)
    : { ...node, children };
}

/**
 * Remove a pane the way tmux closes, breaks, or moves it: the space goes to
 * a neighbouring sibling (see `CloseReflow`) and a split left with one child
 * is replaced by it. Returns undefined for the last pane.
 */
export function removePane(
  root: LayoutNode,
  paneId: string,
  reflow: CloseReflow = "previous",
): LayoutNode | undefined {
  const path = locate(root, paneId);
  if (path === undefined) return root;
  if (path.length === 0) return undefined;
  const removed = removeAt(root as SplitNode, path, reflow);
  return fixOffsets(removed, root.x, root.y);
}

export interface SplitRequest {
  readonly target: string;
  readonly paneId: string;
  readonly kind: SplitKind;
  readonly before: boolean;
  /** New pane size along the split axis, or undefined for an even split. */
  readonly size?: number;
}

function splitSizes(
  saved: number,
  request: SplitRequest,
): { size1: number; size2: number } {
  let size2: number;
  if (request.size === undefined) size2 = Math.floor((saved + 1) / 2) - 1;
  else if (request.before) size2 = saved - request.size - 1;
  else size2 = request.size;
  if (size2 < 1) size2 = 1;
  else if (size2 > saved - 2) size2 = saved - 2;
  return { size1: saved - 1 - size2, size2 };
}

function sizedPair(
  first: LayoutNode,
  second: LayoutNode,
  rect: Rect,
  kind: SplitKind,
  sizes: { size1: number; size2: number },
): [LayoutNode, LayoutNode] {
  if (kind === "row") {
    return [
      { ...first, x: rect.x, y: rect.y, w: sizes.size1, h: rect.h },
      {
        ...second,
        x: rect.x + sizes.size1 + 1,
        y: rect.y,
        w: sizes.size2,
        h: rect.h,
      },
    ];
  }
  return [
    { ...first, x: rect.x, y: rect.y, w: rect.w, h: sizes.size1 },
    {
      ...second,
      x: rect.x,
      y: rect.y + sizes.size1 + 1,
      w: rect.w,
      h: sizes.size2,
    },
  ];
}

/**
 * Split `target` as tmux's layout_split_pane does (not the full-size form).
 * Returns undefined when the pane is too small.
 */
export function splitPane(
  root: LayoutNode,
  request: SplitRequest,
): LayoutNode | undefined {
  const path = locate(root, request.target);
  if (path === undefined) return undefined;
  const target = nodeAt(root, path) as PaneNode;
  const saved = request.kind === "row" ? target.w : target.h;
  if (saved < 3) return undefined;
  const sizes = splitSizes(saved, request);
  const fresh: PaneNode = { ...target, paneId: request.paneId };
  const [lc1, lc2] = request.before ? [fresh, target] : [target, fresh];
  const pair = sizedPair(lc1, lc2, target, request.kind, sizes);
  const parentPath = path.slice(0, -1);
  const parent =
    path.length === 0 ? undefined : (nodeAt(root, parentPath) as SplitNode);
  if (parent !== undefined && parent.kind === request.kind) {
    const index = path.at(-1)!;
    const children = [...parent.children];
    children.splice(index, 1, ...pair);
    return replaceAt(root, parentPath, { ...parent, children });
  }
  const { x, y, w, h } = target;
  const node: SplitNode = { kind: request.kind, x, y, w, h, children: pair };
  return replaceAt(root, path, node);
}

function nodeAt(root: LayoutNode, path: readonly number[]): LayoutNode {
  let node = root;
  for (const index of path) node = (node as SplitNode).children[index]!;
  return node;
}

function replaceAt(
  root: LayoutNode,
  path: readonly number[],
  next: LayoutNode,
): LayoutNode {
  if (path.length === 0) return next;
  const [index, ...rest] = path as [number, ...number[]];
  const split = root as SplitNode;
  const children = [...split.children];
  children[index] = replaceAt(children[index]!, rest, next);
  return { ...split, children };
}

/** Swap two panes' identities in place (swap-pane keeps the cells). */
export function swapPanes(root: LayoutNode, a: string, b: string): LayoutNode {
  if (root.kind === "pane") {
    if (root.paneId === a) return { ...root, paneId: b };
    if (root.paneId === b) return { ...root, paneId: a };
    return root;
  }
  return { ...root, children: root.children.map((c) => swapPanes(c, a, b)) };
}

/** Replace pane identities in depth-first order (select-layout assignment). */
export function assignPanes(
  root: LayoutNode,
  paneIds: readonly string[],
): LayoutNode {
  let next = 0;
  const visit = (node: LayoutNode): LayoutNode =>
    node.kind === "pane"
      ? { ...node, paneId: paneIds[next++]! }
      : { ...node, children: node.children.map(visit) };
  return visit(root);
}

// ---------------------------------------------------------------------------
// Scaling
// ---------------------------------------------------------------------------

/** Split `total` proportionally to `weights`, each part at least one cell. */
function proportional(
  weights: readonly number[],
  total: number,
): number[] | undefined {
  if (total < weights.length) return undefined;
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  const exact = weights.map((weight) => (weight * total) / Math.max(1, sum));
  const parts = exact.map((value) => Math.max(1, Math.floor(value)));
  let remainder = total - parts.reduce((acc, part) => acc + part, 0);
  const order = exact
    .map((value, index) => ({ index, frac: value - Math.floor(value) }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (let step = 0; remainder > 0; step += 1) {
    parts[order[step % order.length]!.index]! += 1;
    remainder -= 1;
  }
  for (let index = parts.length - 1; remainder < 0 && index >= 0; index -= 1) {
    const take = Math.min(parts[index]! - 1, -remainder);
    parts[index]! -= take;
    remainder += take;
  }
  return remainder === 0 ? parts : undefined;
}

function scaleNode(node: LayoutNode, w: number, h: number): LayoutNode {
  if (node.kind === "pane") return { ...node, w, h };
  const row = node.kind === "row";
  const borders = node.children.length - 1;
  const parts = proportional(
    node.children.map((child) => (row ? child.w : child.h)),
    (row ? w : h) - borders,
  );
  if (parts === undefined) throw new LayoutParseError("layout too small");
  const children = node.children.map((child, index) =>
    row
      ? scaleNode(child, parts[index]!, h)
      : scaleNode(child, w, parts[index]!),
  );
  return { ...node, w, h, children };
}

/**
 * Scale a layout to a new window size, keeping proportions. Returns
 * undefined when the window is too small for the structure.
 */
export function scaleLayout(
  root: LayoutNode,
  w: number,
  h: number,
): LayoutNode | undefined {
  try {
    return fixOffsets(scaleNode(root, w, h));
  } catch (error) {
    if (error instanceof LayoutParseError) return undefined;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Managed region
// ---------------------------------------------------------------------------

/**
 * The managed region is the host pane's original cell. tmux may have grown it
 * into a run of siblings in the original parent split (same-direction
 * splits) or a nested split in its place (cross-direction splits).
 */
export interface Region {
  /** Path to the parent split; empty with `whole` when the host was alone. */
  readonly parentPath: readonly number[];
  readonly start: number;
  readonly end: number;
  readonly whole: boolean;
  readonly rect: Rect;
  /** Region panes in depth-first (tmux assignment) order. */
  readonly panes: readonly PaneNode[];
}

export type RegionResolution =
  | { readonly ok: true; readonly region: Region }
  | {
      readonly ok: false;
      readonly reason: "host-missing" | "structure";
    };

function runRect(parent: SplitNode, start: number, end: number): Rect {
  const first = parent.children[start]!;
  const last = parent.children[end - 1]!;
  return parent.kind === "row"
    ? { x: first.x, y: parent.y, w: last.x + last.w - first.x, h: parent.h }
    : { x: parent.x, y: first.y, w: parent.w, h: last.y + last.h - first.y };
}

function siblingsMatch(
  current: SplitNode,
  original: SplitNode,
  skip: number,
): boolean {
  if (current.kind !== original.kind) return false;
  if (current.children.length !== original.children.length) return false;
  return current.children.every(
    (child, index) =>
      index === skip || sameSkeleton(child, original.children[index]!),
  );
}

/**
 * Locate the managed region in `current`, given the original layout taken
 * before the first managed change. Everything outside the region must still
 * have the original structure and panes.
 */
export function resolveRegion(
  current: LayoutNode,
  original: LayoutNode,
  hostPaneId: string,
): RegionResolution {
  const path = locate(original, hostPaneId);
  if (path === undefined || locate(current, hostPaneId) === undefined) {
    return { ok: false, reason: "host-missing" };
  }
  if (path.length === 0) {
    return {
      ok: true,
      region: {
        parentPath: [],
        start: 0,
        end: 1,
        whole: true,
        rect: current,
        panes: layoutPanes(current),
      },
    };
  }
  let cur = current;
  let orig = original;
  for (const index of path.slice(0, -1)) {
    if (cur.kind === "pane" || orig.kind === "pane") {
      return { ok: false, reason: "structure" };
    }
    if (!siblingsMatch(cur, orig, index)) {
      return { ok: false, reason: "structure" };
    }
    cur = cur.children[index]!;
    orig = orig.children[index]!;
  }
  if (cur.kind === "pane" || orig.kind === "pane" || cur.kind !== orig.kind) {
    return { ok: false, reason: "structure" };
  }
  const before = path.at(-1)!;
  const after = orig.children.length - before - 1;
  const end = cur.children.length - after;
  if (end - before < 1) return { ok: false, reason: "structure" };
  const outside = [
    ...cur.children.slice(0, before).map((child, i) => [child, i] as const),
    ...cur.children
      .slice(end)
      .map((child, i) => [child, before + 1 + i] as const),
  ];
  const parent = cur;
  if (!outside.every(([child, i]) => sameSkeleton(child, orig.children[i]!))) {
    return { ok: false, reason: "structure" };
  }
  const panes = parent.children.slice(before, end).flatMap(layoutPanes);
  if (!panes.some((pane) => pane.paneId === hostPaneId)) {
    return { ok: false, reason: "structure" };
  }
  return {
    ok: true,
    region: {
      parentPath: path.slice(0, -1),
      start: before,
      end,
      whole: false,
      rect: runRect(parent, before, end),
      panes,
    },
  };
}

/** The region as one subtree; a run of siblings becomes a split of its own. */
export function regionSubtree(root: LayoutNode, region: Region): LayoutNode {
  if (region.whole) return root;
  const parent = nodeAt(root, region.parentPath) as SplitNode;
  const run = parent.children.slice(region.start, region.end);
  return run.length === 1
    ? run[0]!
    : { kind: parent.kind, ...region.rect, children: run };
}

/** Replace the region with `subtree`, which must cover exactly its rect. */
export function rewriteRegion(
  root: LayoutNode,
  region: Region,
  subtree: LayoutNode,
): LayoutNode {
  if (region.whole) return subtree;
  const parent = nodeAt(root, region.parentPath) as SplitNode;
  // A subtree split the same way as its parent is spliced in, as tmux itself
  // would have built it; other cells are kept unchanged and in order.
  const inserted = subtree.kind === parent.kind ? subtree.children : [subtree];
  const children = [
    ...parent.children.slice(0, region.start),
    ...inserted,
    ...parent.children.slice(region.end),
  ];
  return replaceAt(root, region.parentPath, { ...parent, children });
}

// ---------------------------------------------------------------------------
// Normalized cells
// ---------------------------------------------------------------------------

/**
 * Region-relative cells with separators folded into the pane to the left or
 * above, so the cells tile `rect.w` x `rect.h` exactly.
 */
export function normalizeCells(
  panes: readonly PaneNode[],
  rect: Rect,
): PaneCell[] {
  return panes.map((pane) => ({
    paneId: pane.paneId,
    x: pane.x - rect.x,
    y: pane.y - rect.y,
    cols: pane.w + (pane.x + pane.w < rect.x + rect.w ? 1 : 0),
    rows: pane.h + (pane.y + pane.h < rect.y + rect.h ? 1 : 0),
  }));
}

function cuts(
  cells: readonly PaneCell[],
  start: number,
  end: number,
  axis: "x" | "y",
): number[] {
  const size = axis === "x" ? "cols" : "rows";
  const edges = new Set(cells.map((cell) => cell[axis] + cell[size]));
  return [...edges]
    .filter((edge) => edge > start && edge < end)
    .filter((edge) =>
      cells.every(
        (cell) => cell[axis] + cell[size] <= edge || cell[axis] >= edge,
      ),
    )
    .sort((a, b) => a - b);
}

interface NormRect {
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
}

function inside(cell: PaneCell, rect: NormRect): boolean {
  return (
    cell.x >= rect.x &&
    cell.y >= rect.y &&
    cell.x + cell.cols <= rect.x + rect.cols &&
    cell.y + cell.rows <= rect.y + rect.rows
  );
}

/** Convert a normalized rect back to tmux coordinates inside the region. */
function nativeRect(rect: NormRect, region: Rect): Rect {
  return {
    x: region.x + rect.x,
    y: region.y + rect.y,
    w: rect.cols - (rect.x + rect.cols < region.w ? 1 : 0),
    h: rect.rows - (rect.y + rect.rows < region.h ? 1 : 0),
  };
}

/** Rank of each pane in the required leaf order. */
type Ranks = ReadonlyMap<string, number>;

function ranked(children: readonly LayoutNode[], ranks?: Ranks): boolean {
  if (ranks === undefined) return true;
  const order = children.flatMap(layoutPanes).map((p) => ranks.get(p.paneId)!);
  return order.every((rank, index) => index === 0 || order[index - 1]! < rank);
}

function splitAlong(
  cells: readonly PaneCell[],
  rect: NormRect,
  region: Rect,
  depth: number,
  axis: "x" | "y",
  ranks: Ranks | undefined,
): LayoutNode | undefined {
  const start = axis === "x" ? rect.x : rect.y;
  const end = start + (axis === "x" ? rect.cols : rect.rows);
  const lines = cuts(cells, start, end, axis);
  if (lines.length === 0) return undefined;
  // Cutting at every line gives tmux's flat split; when that order does not
  // fit, a single cut leaves the rest to the next level.
  const options = [
    lines,
    ...(ranks === undefined ? [] : lines.map((l) => [l])),
  ];
  for (const chosen of options) {
    const node = stripsAt(cells, rect, region, depth, axis, ranks, [
      start,
      ...chosen,
      end,
    ]);
    if (node !== undefined) return node;
  }
  return undefined;
}

function stripsAt(
  cells: readonly PaneCell[],
  rect: NormRect,
  region: Rect,
  depth: number,
  axis: "x" | "y",
  ranks: Ranks | undefined,
  bounds: readonly number[],
): LayoutNode | undefined {
  const children: LayoutNode[] = [];
  for (let index = 0; index + 1 < bounds.length; index += 1) {
    const from = bounds[index]!;
    const to = bounds[index + 1]!;
    const strip: NormRect =
      axis === "x"
        ? { x: from, y: rect.y, cols: to - from, rows: rect.rows }
        : { x: rect.x, y: from, cols: rect.cols, rows: to - from };
    const child = guillotine(
      cells.filter((cell) => inside(cell, strip)),
      strip,
      region,
      depth + 1,
      ranks,
    );
    if (child === undefined) return undefined;
    children.push(child);
  }
  if (!ranked(children, ranks)) return undefined;
  return {
    kind: axis === "x" ? "row" : "column",
    ...nativeRect(rect, region),
    children,
  };
}

/**
 * Nested splits for `cells`. A tiling can often be cut either way first (a
 * 2x2 grid is columns of rows or rows of columns); with `ranks`, only a tree
 * whose leaves follow that order is accepted.
 */
function guillotine(
  cells: readonly PaneCell[],
  rect: NormRect,
  region: Rect,
  depth: number,
  ranks?: Ranks,
): LayoutNode | undefined {
  if (depth > MAX_DEPTH) return undefined;
  if (cells.length === 1) {
    const cell = cells[0]!;
    const exact =
      cell.x === rect.x &&
      cell.y === rect.y &&
      cell.cols === rect.cols &&
      cell.rows === rect.rows;
    return exact
      ? { kind: "pane", paneId: cell.paneId, ...nativeRect(rect, region) }
      : undefined;
  }
  return (
    splitAlong(cells, rect, region, depth, "x", ranks) ??
    splitAlong(cells, rect, region, depth, "y", ranks)
  );
}

/**
 * Build the tmux subtree for normalized cells that tile the region exactly.
 * With `order`, the subtree's panes appear in that order (tmux assigns
 * select-layout cells to panes in list order). Returns undefined when the
 * cells do not tile the region, cannot be expressed as nested splits (in
 * that order), or a cell would be narrower than one native cell.
 */
export function cellsToSubtree(
  cells: readonly PaneCell[],
  region: Rect,
  order?: readonly string[],
): LayoutNode | undefined {
  if (cells.length === 0) return undefined;
  const area = cells.reduce((sum, cell) => sum + cell.cols * cell.rows, 0);
  const valid = cells.every(
    (cell) =>
      [cell.x, cell.y, cell.cols, cell.rows].every(Number.isInteger) &&
      cell.cols > 0 &&
      cell.rows > 0 &&
      inside(cell, { x: 0, y: 0, cols: region.w, rows: region.h }),
  );
  if (!valid || area !== region.w * region.h) return undefined;
  const ranks =
    order === undefined
      ? undefined
      : new Map(order.map((paneId, index) => [paneId, index]));
  if (ranks !== undefined && cells.some((cell) => !ranks.has(cell.paneId))) {
    return undefined;
  }
  const tree = guillotine(
    cells,
    { x: 0, y: 0, cols: region.w, rows: region.h },
    region,
    0,
    ranks,
  );
  if (tree === undefined) return undefined;
  const panes = layoutPanes(tree);
  return panes.every((pane) => pane.w > 0 && pane.h > 0) ? tree : undefined;
}

/** Bounding-box intersection test (floating panes against the region). */
export function intersects(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  );
}
