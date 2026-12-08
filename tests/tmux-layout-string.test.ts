import { describe, expect, it } from "vitest";
import {
  LayoutParseError,
  cellsToSubtree,
  layoutChecksum,
  layoutConsistent,
  layoutPanes,
  normalizeCells,
  parseLayout,
  removePane,
  resolveRegion,
  rewriteRegion,
  scaleLayout,
  serializeLayout,
  splitPane,
  type LayoutNode,
} from "../src/layout-adapters/tmux-layout";

// Captured from real tmux servers (3.4 legacy, 3.8 JSON) for the same window:
// %0 on the left, %1 above %2 on the right.
const LEGACY =
  "95e4,120x40,0,0{60x40,0,0,0,59x40,61,0[59x20,61,0,1,59x19,61,21,2]}";
const JSON_38 =
  '{"V":2,"L":{"t":"h","w":120,"h":40,"x":0,"y":0,"c":[{"t":"p","w":60,"h":40,"x":0,"y":0,"a":true,"i":0,"I":"%0"},{"t":"v","w":59,"h":40,"x":61,"y":0,"c":[{"t":"p","w":59,"h":20,"x":61,"y":0,"i":1,"I":"%1"},{"t":"p","w":59,"h":19,"x":61,"y":21,"i":2,"I":"%2"}]}]}}';
// tmux 3.8 lists floating panes among the tiled children with a z-order.
const JSON_FLOATING =
  '{"V":2,"L":{"t":"v","w":120,"h":40,"x":0,"y":0,"c":[{"t":"h","w":120,"h":40,"x":0,"y":0,"c":[{"t":"p","w":60,"h":40,"x":0,"y":0,"a":true,"i":0,"I":"%0"},{"t":"p","w":59,"h":40,"x":61,"y":0,"i":1,"I":"%2"}]},{"t":"p","w":60,"h":10,"x":4,"y":2,"i":2,"z":0,"I":"%1"}]}}';

function legacy(body: string): string {
  return `${layoutChecksum(body)},${body}`;
}

function ids(node: LayoutNode): string[] {
  return layoutPanes(node).map((pane) => pane.paneId);
}

describe("tmux layout strings", () => {
  it("computes tmux's checksum for known layouts", () => {
    expect(layoutChecksum(LEGACY.slice(5))).toBe("95e4");
    expect(
      layoutChecksum(
        "120x40,0,0{60x40,0,0,2,59x40,61,0[59x20,61,0,0,59x19,61,21,1]}",
      ),
    ).toBe("57d3");
  });

  it("round-trips legacy layouts byte for byte", () => {
    const parsed = parseLayout(LEGACY);
    expect(parsed.format).toBe("legacy");
    expect(parsed.checksum).toBe("95e4");
    expect(ids(parsed.root)).toEqual(["%0", "%1", "%2"]);
    expect(serializeLayout(parsed.root)).toBe(LEGACY);
  });

  it("parses tmux 3.8 JSON into the same tree", () => {
    const parsed = parseLayout(JSON_38);
    expect(parsed.format).toBe("json");
    expect(parsed.checksum).toBeUndefined();
    expect(serializeLayout(parsed.root)).toBe(LEGACY);
  });

  it("lifts floating panes out of the tiling", () => {
    const parsed = parseLayout(JSON_FLOATING);
    expect(parsed.floating).toEqual([
      { paneId: "%1", x: 4, y: 2, w: 60, h: 10 },
    ]);
    expect(parsed.root.kind).toBe("row");
    expect(ids(parsed.root)).toEqual(["%0", "%2"]);
  });

  it("parses pane ids beyond the cell extent limit", () => {
    const text = legacy("80x24,0,0{40x24,0,0,1,39x24,41,0,10001}");
    expect(ids(parseLayout(text).root)).toEqual(["%1", "%10001"]);
    expect(serializeLayout(parseLayout(text).root)).toBe(text);
    expect(() => parseLayout(legacy("80x24,0,0,1234567890"))).toThrow(
      LayoutParseError,
    );
  });

  it("parses tmux 3.7's floating section, including off-window offsets", () => {
    const parsed = parseLayout(
      legacy("80x24,0,0{40x24,0,0,1,39x24,41,0,2}<10x5,3,3,4,20x6,-2,-1,5>"),
    );
    expect(ids(parsed.root)).toEqual(["%1", "%2"]);
    expect(parsed.floating).toEqual([
      { paneId: "%4", x: 3, y: 3, w: 10, h: 5 },
      { paneId: "%5", x: -2, y: -1, w: 20, h: 6 },
    ]);
    expect(() => parseLayout(legacy("80x24,0,0,1<10x5,3,3,4"))).toThrow(
      LayoutParseError,
    );
  });

  it("rejects malformed input with closed errors that never echo it", () => {
    const secret = "secret-token-value";
    for (const text of [
      "",
      "zzzz,1x1,0,0,1",
      "0000,120x40,0,0,0",
      `${LEGACY}trailing`,
      legacy("120x40,0,0{60x40,0,0,0}"),
      legacy("120x40,0,0{60x40,0,0,0,58x40,61,0,1}"),
      `{"V":3,"L":{}}`,
      `{"V":2,"L":{"t":"p","w":1,"h":1,"x":0,"y":0,"I":"${secret}"}}`,
      `{${secret}`,
      "x".repeat(70_000),
    ]) {
      let caught: unknown;
      try {
        parseLayout(text);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LayoutParseError);
      expect(String(caught)).not.toContain(secret);
    }
  });

  it("checks tmux's layout invariants", () => {
    expect(layoutConsistent(parseLayout(LEGACY).root)).toBe(true);
    const root = parseLayout(LEGACY).root;
    expect(layoutConsistent({ ...root, w: 121 })).toBe(false);
  });
});

describe("tmux reflow", () => {
  it("splits like layout_split_pane, including -b and sizes", () => {
    const root: LayoutNode = {
      kind: "pane",
      paneId: "%0",
      x: 0,
      y: 0,
      w: 120,
      h: 40,
    };
    const right = splitPane(root, {
      target: "%0",
      paneId: "%1",
      kind: "row",
      before: false,
    });
    // Real tmux: split-window -h on 120 columns gives 60 | 59.
    expect(serializeLayout(right!)).toBe(
      legacy("120x40,0,0{60x40,0,0,0,59x40,61,0,1}"),
    );
    const sized = splitPane(root, {
      target: "%0",
      paneId: "%1",
      kind: "row",
      before: true,
      size: 36,
    });
    expect(serializeLayout(sized!)).toBe(
      legacy("120x40,0,0{36x40,0,0,1,83x40,37,0,0}"),
    );
    const nested = splitPane(right!, {
      target: "%1",
      paneId: "%2",
      kind: "column",
      before: false,
    });
    expect(serializeLayout(nested!)).toBe(LEGACY);
    const flat = splitPane(right!, {
      target: "%1",
      paneId: "%2",
      kind: "row",
      before: false,
    });
    expect(ids(flat!)).toEqual(["%0", "%1", "%2"]);
    expect(flat!.kind).toBe("row");
  });

  it("closes like layout_destroy_cell, giving space to the previous cell", () => {
    const root = parseLayout(LEGACY).root;
    expect(serializeLayout(removePane(root, "%2")!)).toBe(
      legacy("120x40,0,0{60x40,0,0,0,59x40,61,0,1}"),
    );
    // A first child gives its space to the next sibling.
    expect(serializeLayout(removePane(root, "%0")!)).toBe(
      legacy("120x40,0,0[120x20,0,0,1,120x19,0,21,2]"),
    );
    expect(
      removePane({ kind: "pane", paneId: "%0", x: 0, y: 0, w: 1, h: 1 }, "%0"),
    ).toBeUndefined();
  });

  it("models tmux 3.8, which gives a closed cell's space to the next cell", () => {
    // Captured from tmux 3.4 and 3.8: closing the middle of 84 | 84 | 30.
    const root = parseLayout(
      legacy("200x50,0,0{84x50,0,0,0,84x50,85,0,2,30x50,170,0,1}"),
    ).root;
    expect(serializeLayout(removePane(root, "%2", "previous")!)).toBe(
      legacy("200x50,0,0{169x50,0,0,0,30x50,170,0,1}"),
    );
    expect(serializeLayout(removePane(root, "%2", "next")!)).toBe(
      legacy("200x50,0,0{84x50,0,0,0,115x50,85,0,1}"),
    );
    // A last cell still gives its space to the previous one.
    expect(serializeLayout(removePane(root, "%1", "next")!)).toBe(
      legacy("200x50,0,0{84x50,0,0,0,115x50,85,0,2}"),
    );
  });

  it("scales proportionally and refuses impossible sizes", () => {
    const root = parseLayout(LEGACY).root;
    const scaled = scaleLayout(root, 240, 80)!;
    expect(layoutConsistent(scaled)).toBe(true);
    expect(scaled.w).toBe(240);
    expect(layoutPanes(scaled).map((pane) => pane.w)).toEqual([121, 118, 118]);
    expect(scaleLayout(root, 2, 2)).toBeUndefined();
  });
});

describe("managed region", () => {
  // %9 is unmanaged on the left; the host %0 has the right-hand cell.
  const original = parseLayout(
    legacy("120x40,0,0{40x40,0,0,9,79x40,41,0,0}"),
  ).root;

  it("follows same-direction growth as a run of siblings", () => {
    const current = splitPane(original, {
      target: "%0",
      paneId: "%1",
      kind: "row",
      before: false,
    })!;
    const resolved = resolveRegion(current, original, "%0");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.region.rect).toEqual({ x: 41, y: 0, w: 79, h: 40 });
    expect(resolved.region.panes.map((p) => p.paneId)).toEqual(["%0", "%1"]);
    const cells = normalizeCells(resolved.region.panes, resolved.region.rect);
    expect(cells.reduce((sum, c) => sum + c.cols * c.rows, 0)).toBe(79 * 40);
  });

  it("follows cross-direction growth as a nested split", () => {
    const current = splitPane(original, {
      target: "%0",
      paneId: "%1",
      kind: "column",
      before: false,
    })!;
    const resolved = resolveRegion(current, original, "%0");
    expect(resolved.ok && resolved.region.panes.length).toBe(2);
  });

  it("reports structural changes outside the region", () => {
    const current = splitPane(original, {
      target: "%9",
      paneId: "%5",
      kind: "column",
      before: false,
    })!;
    expect(resolveRegion(current, original, "%0")).toEqual({
      ok: false,
      reason: "structure",
    });
    expect(resolveRegion(original, original, "%7")).toEqual({
      ok: false,
      reason: "host-missing",
    });
  });

  it("rewrites only the region and keeps other cells byte-identical", () => {
    const current = splitPane(original, {
      target: "%0",
      paneId: "%1",
      kind: "row",
      before: false,
    })!;
    const resolved = resolveRegion(current, original, "%0");
    if (!resolved.ok) throw new Error("unresolved");
    const { rect } = resolved.region;
    const subtree = cellsToSubtree(
      [
        { paneId: "%0", x: 0, y: 0, cols: 47, rows: 40 },
        { paneId: "%1", x: 47, y: 0, cols: 32, rows: 40 },
      ],
      rect,
    )!;
    const next = rewriteRegion(current, resolved.region, subtree);
    expect(layoutConsistent(next)).toBe(true);
    expect(layoutPanes(next)[0]).toEqual(layoutPanes(current)[0]);
    expect(ids(next)).toEqual(["%9", "%0", "%1"]);
    expect(serializeLayout(next)).toBe(
      legacy("120x40,0,0{40x40,0,0,9,46x40,41,0,0,32x40,88,0,1}"),
    );
  });

  it("builds guillotine subtrees from normalized cells", () => {
    const rect = { x: 0, y: 0, w: 120, h: 40 };
    const grid = cellsToSubtree(
      [
        { paneId: "%0", x: 0, y: 0, cols: 60, rows: 40 },
        { paneId: "%1", x: 60, y: 0, cols: 30, rows: 20 },
        { paneId: "%2", x: 90, y: 0, cols: 30, rows: 20 },
        { paneId: "%3", x: 60, y: 20, cols: 60, rows: 20 },
      ],
      rect,
    )!;
    expect(layoutConsistent(grid)).toBe(true);
    expect(ids(grid)).toEqual(["%0", "%1", "%2", "%3"]);
    expect(normalizeCells(layoutPanes(grid), rect)).toEqual([
      { paneId: "%0", x: 0, y: 0, cols: 60, rows: 40 },
      { paneId: "%1", x: 60, y: 0, cols: 30, rows: 20 },
      { paneId: "%2", x: 90, y: 0, cols: 30, rows: 20 },
      { paneId: "%3", x: 60, y: 20, cols: 60, rows: 20 },
    ]);
    // A 2x2 grid cuts either way first; the required order picks the cut.
    const quad = [
      { paneId: "%1", x: 0, y: 0, cols: 60, rows: 20 },
      { paneId: "%2", x: 60, y: 0, cols: 60, rows: 20 },
      { paneId: "%3", x: 0, y: 20, cols: 60, rows: 20 },
      { paneId: "%4", x: 60, y: 20, cols: 60, rows: 20 },
    ];
    expect(ids(cellsToSubtree(quad, rect, ["%1", "%2", "%3", "%4"])!)).toEqual([
      "%1",
      "%2",
      "%3",
      "%4",
    ]);
    expect(ids(cellsToSubtree(quad, rect, ["%1", "%3", "%2", "%4"])!)).toEqual([
      "%1",
      "%3",
      "%2",
      "%4",
    ]);
    expect(
      cellsToSubtree(quad, rect, ["%4", "%1", "%2", "%3"]),
    ).toBeUndefined();
    // Gaps, overlaps, and pinwheels cannot be expressed.
    expect(
      cellsToSubtree([{ paneId: "%0", x: 0, y: 0, cols: 10, rows: 40 }], rect),
    ).toBeUndefined();
    const pinwheel = [
      { paneId: "%0", x: 0, y: 0, cols: 2, rows: 1 },
      { paneId: "%1", x: 2, y: 0, cols: 1, rows: 2 },
      { paneId: "%2", x: 1, y: 2, cols: 2, rows: 1 },
      { paneId: "%3", x: 0, y: 1, cols: 1, rows: 2 },
      { paneId: "%4", x: 1, y: 1, cols: 1, rows: 1 },
    ];
    expect(
      cellsToSubtree(pinwheel, { x: 0, y: 0, w: 3, h: 3 }),
    ).toBeUndefined();
  });
});
