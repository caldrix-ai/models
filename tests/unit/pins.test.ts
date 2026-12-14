import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../..");
const toolPin = (rel: string, tool: string): string => {
  const m = new RegExp(`^${tool}\\s*=\\s*"([^"]+)"`, "m").exec(readFileSync(path.join(root, rel), "utf8"));
  if (m === null || m[1] === undefined) throw new Error(`${rel} pins no ${tool}`);
  return m[1];
};

describe("pins follow the website", () => {
  it("node_and_pnpm_pins_equal_the_websites", () => {
    for (const tool of ["node", "pnpm"]) {
      expect(toolPin("models-js/mise.toml", tool)).toBe(toolPin("web/mise.toml", tool));
    }
  });
});
