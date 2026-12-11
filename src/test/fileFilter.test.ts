import * as assert from "node:assert";

import type * as vscode from "vscode";

import { fileFilterMatcher } from "../review/fileFilter.js";
import { ReviewStore } from "../storage/ReviewStore.js";

const PATHS = [
  "README.md",
  "src/app.ts",
  "src/app.test.ts",
  "src/view.tsx",
  "src/dist.ts",
  "src/lib/src/deep.ts",
  "pkg/web/form.spec.tsx",
  ".next/cache/page.js",
  "apps/site/.next/server.js",
  "dist/index.js",
  "packages/core/dist/index.js",
  "distribution/notes.md",
];

function visible(include: string, exclude: string, enabled = true): string[] {
  const matches = fileFilterMatcher({ include, exclude, enabled });
  return PATHS.filter((path) => matches(path));
}

suite("File filter patterns", () => {
  test("an empty filter shows every file", () => {
    assert.deepStrictEqual(visible("", ""), PATHS);
  });

  test("a disabled filter shows every file and keeps its patterns", () => {
    assert.deepStrictEqual(visible("src/**", "*.test.*", false), PATHS);
  });

  test("excludes test files, build folders and dot folders the way the Search panel does", () => {
    assert.deepStrictEqual(visible("", "*.test.*,*.spec.*,.next,dist/"), [
      "README.md",
      "src/app.ts",
      "src/view.tsx",
      "src/dist.ts",
      "src/lib/src/deep.ts",
      "distribution/notes.md",
    ]);
  });

  test("a pattern with no slash matches at any depth", () => {
    assert.deepStrictEqual(visible("*.md", ""), ["README.md", "distribution/notes.md"]);
  });

  test("a folder name includes every file below that folder at any depth", () => {
    assert.deepStrictEqual(visible("src", ""), [
      "src/app.ts",
      "src/app.test.ts",
      "src/view.tsx",
      "src/dist.ts",
      "src/lib/src/deep.ts",
    ]);
  });

  test("a pattern that starts with ./ is anchored to the repository root", () => {
    assert.deepStrictEqual(visible("./src/lib", ""), ["src/lib/src/deep.ts"]);
    assert.deepStrictEqual(
      visible("", "./dist"),
      PATHS.filter((path) => path !== "dist/index.js"),
    );
  });

  test("a pattern that starts with a dot matches that suffix", () => {
    assert.deepStrictEqual(visible(".tsx", ""), ["src/view.tsx", "pkg/web/form.spec.tsx"]);
  });

  test("a comma inside braces does not split the pattern", () => {
    assert.deepStrictEqual(visible("src/*.{ts,tsx}", ""), [
      "src/app.ts",
      "src/app.test.ts",
      "src/view.tsx",
      "src/dist.ts",
      "src/lib/src/deep.ts",
    ]);
  });

  test("spaces around patterns are ignored and exclude wins over include", () => {
    assert.deepStrictEqual(visible(" src/** , pkg/** ", " *.test.* , *.spec.* "), [
      "src/app.ts",
      "src/view.tsx",
      "src/dist.ts",
      "src/lib/src/deep.ts",
    ]);
  });
});

class MemoryMemento implements vscode.Memento {
  private readonly values = new Map<string, unknown>();
  keys(): readonly string[] {
    return [...this.values.keys()];
  }
  get<T>(key: string, fallback?: T): T {
    return (this.values.has(key) ? this.values.get(key) : fallback) as T;
  }
  update(key: string, value: unknown): Thenable<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }
}

suite("File filter history", () => {
  test("keeps the five most recent patterns per list, newest first, without repeats", async () => {
    const store = new ReviewStore(new MemoryMemento());
    for (const patterns of ["a", "b", "c", "a", "d", "e", "f"]) {
      await store.addFileFilterHistory("exclude", patterns);
    }
    await store.addFileFilterHistory("include", "src/**");

    assert.deepStrictEqual(store.getFileFilterHistory("exclude"), ["f", "e", "d", "a", "c"]);
    assert.deepStrictEqual(store.getFileFilterHistory("include"), ["src/**"]);
  });
});
