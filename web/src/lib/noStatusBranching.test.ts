/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function collect(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      return collect(full);
    }
    return /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

describe("UI behavior is driven by state machine actions", () => {
  it("does not compare work item status strings in web/src", () => {
    const pattern = /\b(?:item|it|workItem|dragged|target)(?:\(\))?\.status\s*[!=]==?\s*"/;
    const offenders = collect(join(__dirname, "..")).filter((file) =>
      pattern.test(readFileSync(file, "utf8"))
    );
    expect(offenders).toEqual([]);
  });
});
