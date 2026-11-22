import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDotEnv } from "./env.js";

const NAME = "STANTAL_ENV_TEST_KEY";

afterEach(() => {
  delete process.env[NAME];
});

describe("loadDotEnv", () => {
  it("reads the project's own file, wherever the process started", () => {
    const root = mkdtempSync(join(tmpdir(), "stantal-env-"));
    writeFileSync(join(root, ".env"), `${NAME}=from-env\n`);
    loadDotEnv(root);
    expect(process.env[NAME]).toBe("from-env");
  });

  it("reads .env.local first", () => {
    const root = mkdtempSync(join(tmpdir(), "stantal-env-"));
    writeFileSync(join(root, ".env"), `${NAME}=from-env\n`);
    writeFileSync(join(root, ".env.local"), `${NAME}=from-local\n`);
    loadDotEnv(root);
    expect(process.env[NAME]).toBe("from-local");
  });

  it("is quiet when there is no file", () => {
    expect(() => loadDotEnv(mkdtempSync(join(tmpdir(), "stantal-env-")))).not.toThrow();
  });
});
