import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path: string): string =>
  readFileSync(new URL(path, root), "utf8");

const PURE_LAYOUT_MODULES = [
  "src/layout-core.ts",
  "src/layout-presets.ts",
  "src/layout-reconciler.ts",
];
const ALLOWED_IMPORTS = new Set([
  "./assert-never",
  "./layout-core",
  "./layout-presets",
]);

function importSpecifiers(source: string): string[] {
  const pattern =
    /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/gu;
  return [...source.matchAll(pattern)].map(
    (match) => match[1] ?? match[2] ?? "",
  );
}

describe("pure layout module boundary", () => {
  it.each(PURE_LAYOUT_MODULES)(
    "%s imports only pure layout modules",
    (path) => {
      const source = read(path);
      for (const specifier of importSpecifiers(source)) {
        expect(ALLOWED_IMPORTS, `${path} imports ${specifier}`).toContain(
          specifier,
        );
      }
      expect(source).not.toMatch(/\bimport\s*\(/u);
      expect(source).not.toMatch(/\brequire\s*\(/u);
      expect(source).not.toMatch(/node:/u);
    },
  );

  it.each(PURE_LAYOUT_MODULES)(
    "%s reads no ambient time, randomness, or process state",
    (path) => {
      const source = read(path);
      expect(source).not.toMatch(/\bDate\b/u);
      expect(source).not.toMatch(/\bMath\.random\b/u);
      expect(source).not.toMatch(/\bperformance\b/u);
      expect(source).not.toMatch(/\bprocess\s*\./u);
      expect(source).not.toMatch(/\bglobalThis\b/u);
      expect(source).not.toMatch(/\bset(?:Timeout|Interval|Immediate)\b/u);
      expect(source).not.toMatch(/\bconsole\./u);
    },
  );

  it("keeps the assert-never dependency itself import-free", () => {
    expect(importSpecifiers(read("src/assert-never.ts"))).toEqual([]);
  });

  it("checks the pure layout modules in the strict core scope and ships them", () => {
    const tsconfig = JSON.parse(read("tsconfig.core.json")) as {
      include: string[];
    };
    const pkg = JSON.parse(read("package.json")) as { files: string[] };
    for (const path of PURE_LAYOUT_MODULES) {
      expect(tsconfig.include).toContain(path);
      expect(pkg.files).toContain(path);
    }
  });
});
