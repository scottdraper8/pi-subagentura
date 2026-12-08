import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRESETS,
  MAIN_MIN_COLS,
  MAIN_MIN_ROWS,
  compile,
  fitCount,
  validatePreset,
  type Cell,
  type LayoutPreset,
} from "../../src/layout-presets";
import { propertyParameters } from "./property-options";

const ERROR_CODES = new Set([
  "not-object",
  "unknown-property",
  "missing-field",
  "invalid-type",
  "invalid-id",
  "reserved-id",
  "invalid-label",
  "out-of-range",
  "invalid-value",
  "invalid-native",
  "unreadable",
]);

const presetArb: fc.Arbitrary<LayoutPreset> = fc.record({
  id: fc
    .stringMatching(/^[a-z][a-z0-9-]{0,47}$/u)
    .filter((id) => id !== "off" && !BUILTIN_PRESETS.some((p) => p.id === id)),
  label: fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}[A-Za-z0-9]$/u),
  main: fc.record({
    position: fc.constantFrom("left", "right", "top", "bottom"),
    size: fc.integer({ min: 20, max: 85 }),
  }),
  agents: fc.record({
    arrangement: fc.constantFrom("stack", "row", "grid", "single"),
    maxVisible: fc.integer({ min: 1, max: 12 }),
    minCols: fc.integer({ min: 10, max: 200 }),
    minRows: fc.integer({ min: 3, max: 100 }),
  }),
  overflow: fc.constant("park"),
  focus: fc.record({ zoomPromoted: fc.boolean() }),
  native: fc.dictionary(
    fc.stringMatching(/^[a-z][a-z0-9-]{0,31}$/u),
    fc.stringMatching(/^[a-z][a-z0-9:=._-]{0,40}$/u),
    { maxKeys: 4 },
  ),
});

const hostArb = fc.record({
  cols: fc.integer({ min: 1, max: 400 }),
  rows: fc.integer({ min: 1, max: 150 }),
});

function overlaps(a: Cell, b: Cell): boolean {
  return (
    a.x < b.x + b.cols &&
    b.x < a.x + a.cols &&
    a.y < b.y + b.rows &&
    b.y < a.y + a.rows
  );
}

function sortedNative(native: Readonly<Record<string, string>>): string[] {
  return Object.keys(native).sort();
}

describe("layout preset properties", () => {
  it("compiles cells that tile the host exactly and respect minimum sizes", () => {
    fc.assert(
      fc.property(
        fc.oneof(presetArb, fc.constantFrom(...BUILTIN_PRESETS)),
        fc.integer({ min: 0, max: 14 }),
        hostArb,
        (preset, count, host) => {
          const cells = compile(preset, count, host);
          const area = cells.reduce(
            (sum, cell) => sum + cell.cols * cell.rows,
            0,
          );
          expect(area).toBe(host.cols * host.rows);
          cells.forEach((cell, index) => {
            expect(cell.x).toBeGreaterThanOrEqual(0);
            expect(cell.y).toBeGreaterThanOrEqual(0);
            expect(cell.x + cell.cols).toBeLessThanOrEqual(host.cols);
            expect(cell.y + cell.rows).toBeLessThanOrEqual(host.rows);
            for (const other of cells.slice(index + 1)) {
              expect(overlaps(cell, other)).toBe(false);
            }
          });
          const [main, ...agents] = cells;
          expect(main?.slot).toBe("main");
          expect(agents.length).toBeLessThanOrEqual(
            Math.min(count, preset.agents.maxVisible),
          );
          expect(agents.length).toBeLessThanOrEqual(fitCount(preset, host));
          agents.forEach((cell, slot) => {
            expect(cell.slot).toBe(slot);
            expect(cell.cols).toBeGreaterThanOrEqual(preset.agents.minCols);
            expect(cell.rows).toBeGreaterThanOrEqual(preset.agents.minRows);
          });
          if (agents.length > 0 && main !== undefined) {
            expect(main.cols).toBeGreaterThanOrEqual(MAIN_MIN_COLS);
            expect(main.rows).toBeGreaterThanOrEqual(MAIN_MIN_ROWS);
          }
        },
      ),
      propertyParameters(),
    );
  });

  it("never throws and reports only closed codes for arbitrary input", () => {
    const hostile = fc.constantFrom<unknown>(
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error("keys");
          },
        },
      ),
      new Proxy(
        {},
        {
          getPrototypeOf: () => {
            throw new Error("proto");
          },
        },
      ),
      Object.create(null),
      Object.defineProperty({}, "id", { enumerable: true, get: () => "x" }),
    );
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          hostile,
          presetArb.map((p) => ({ ...p, extra: 1 })),
        ),
        (input) => {
          const result = validatePreset(input);
          if (result.ok) return;
          expect(result.errors.length).toBeGreaterThan(0);
          for (const error of result.errors) {
            expect(ERROR_CODES.has(error.code)).toBe(true);
            expect(Object.keys(error).sort()).toEqual(["code", "field"]);
          }
        },
      ),
      propertyParameters(),
    );
  });

  it("never echoes input strings in validation errors", () => {
    const secret = fc.stringMatching(/^[A-Z]{12,20}$/u);
    fc.assert(
      fc.property(secret, presetArb, (value, preset) => {
        const inputs: unknown[] = [
          { ...preset, [value]: value },
          { ...preset, id: value },
          { ...preset, label: `${value}\u0000` },
          { ...preset, main: { ...preset.main, position: value } },
          { ...preset, native: { [value]: value } },
        ];
        for (const input of inputs) {
          const result = validatePreset(input);
          expect(result.ok).toBe(false);
          expect(JSON.stringify(result)).not.toContain(value);
        }
      }),
      propertyParameters(),
    );
  });

  it("round-trips generated valid presets", () => {
    fc.assert(
      fc.property(presetArb, (preset) => {
        const result = validatePreset(preset);
        expect(result).toEqual({ ok: true, preset });
        if (!result.ok) return;
        expect(validatePreset(result.preset)).toEqual(result);
        expect(sortedNative(result.preset.native)).toEqual(
          sortedNative(preset.native),
        );
      }),
      propertyParameters(),
    );
  });
});
