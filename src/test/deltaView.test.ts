import * as assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as vscode from "vscode";

import { Commands } from "../config.js";
import { DiffService, type NetChange } from "../git/DiffService.js";
import { BulkTargetArg, DeltaArg, FileArg, FilesArg } from "../review/commandArgs.js";
import { buildDelta, type DeltaFile } from "../review/delta.js";
import type { GuidedReviewState } from "../review/guidedPlan.js";
import {
  ReviewController,
  viewModeItems,
  type ActiveFile,
  type RepoChangedFile,
  type RepositoryReviewState,
  type ReviewState,
  type ViewModeItem,
} from "../review/ReviewController.js";
import { SeenFiles } from "../review/SeenFiles.js";
import { NO_FILE_FILTER } from "../review/fileFilter.js";
import type {
  ChangesMode,
  CompareTo,
  FileFilter,
  FileFilterField,
  FileGroup,
  FileLayout,
  FileScope,
} from "../types.js";
import { buildFileTree } from "../views/fileTree.js";
import { deltaFileItem, MainTreeProvider, treeDecoration } from "../views/MainTreeProvider.js";

const REPO = "/repo";
const EXTENSION = vscode.Uri.file("/ext");

function layer(
  filePath: string,
  group: FileGroup,
  over: Partial<RepoChangedFile> = {},
): RepoChangedFile {
  return {
    repoRoot: REPO,
    path: filePath,
    group,
    status: "M",
    additions: 1,
    deletions: 0,
    ...over,
  };
}

function net(filePath: string, over: Partial<NetChange> = {}): NetChange {
  return {
    path: filePath,
    status: "M",
    additions: 5,
    deletions: 2,
    contentId: `blob-${filePath}`,
    ...over,
  };
}

function repository(
  layers: RepoChangedFile[],
  netChanges: NetChange[],
  files?: string[],
): RepositoryReviewState {
  return {
    repoRoot: REPO,
    displayName: "repo",
    files,
    changes: {
      staged: layers.filter((f) => f.group === "staged"),
      unstaged: layers.filter((f) => f.group === "unstaged"),
      committed: layers.filter((f) => f.group === "committed"),
      net: netChanges,
      compareLabel: "HEAD",
      compareRef: null,
    },
  };
}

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

function makeRepo(): {
  root: string;
  git: (args: string[]) => string;
  write: (name: string, text: string) => void;
} {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "paireto-delta-")));
  const git = (args: string[]): string =>
    execFileSync("git", args, { cwd: root }).toString().trim();
  const write = (name: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  write("base.txt", "one\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  return { root, git, write };
}

suite("Delta view — net changes against Compare To", () => {
  test("a file added on the branch and edited since reports one net add with combined counts", async () => {
    const { root, git, write } = makeRepo();
    try {
      const base = git(["rev-parse", "HEAD"]);
      write("feature.txt", "a\nb\n");
      git(["add", "feature.txt"]);
      git(["commit", "-q", "-m", "feature"]);
      write("feature.txt", "a\nb\nc\n");

      const changes = await new DiffService().getChanges(root, { kind: "ref", ref: base });

      const feature = changes.net.find((f) => f.path === "feature.txt");
      assert.deepStrictEqual(
        feature && {
          status: feature.status,
          additions: feature.additions,
          deletions: feature.deletions,
        },
        { status: "A", additions: 3, deletions: 0 },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("work that lands on the Compare To branch after the fork is not part of the changes", async () => {
    const { root, git, write } = makeRepo();
    try {
      git(["checkout", "-q", "-b", "feature"]);
      write("feature.txt", "feature\n");
      git(["add", "feature.txt"]);
      git(["commit", "-q", "-m", "feature"]);
      git(["checkout", "-q", "main"]);
      write("main-only.txt", "main\n");
      write("base.txt", "one\ntwo\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "main moves on"]);
      git(["checkout", "-q", "feature"]);
      write("work.txt", "work\n");

      const diff = new DiffService();
      for (const compareTo of [{ kind: "default" }, { kind: "ref", ref: "main" }] as const) {
        const changes = await diff.getChanges(root, compareTo);
        const paths = (files: { path: string }[]): string[] => files.map((f) => f.path);
        assert.deepStrictEqual(
          {
            committed: paths(changes.committed),
            net: paths(changes.net),
            compareRef: changes.compareRef,
          },
          {
            committed: ["feature.txt"],
            net: ["feature.txt", "work.txt"],
            compareRef: git(["merge-base", "main", "HEAD"]),
          },
          `Compare To ${compareTo.kind}`,
        );
        assert.strictEqual(changes.compareLabel, "main");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("an untracked file is part of the net changes", async () => {
    const { root, write } = makeRepo();
    try {
      write("fresh.txt", "x\ny\n");

      const changes = await new DiffService().getChanges(root, { kind: "head" });

      assert.deepStrictEqual(
        changes.net.map((f) => ({ path: f.path, status: f.status, additions: f.additions })),
        [{ path: "fresh.txt", status: "U", additions: 2 }],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file's content id changes when its working tree content changes", async () => {
    const { root, write } = makeRepo();
    try {
      const diff = new DiffService();
      write("base.txt", "two\n");
      const before = (await diff.getChanges(root, { kind: "head" })).net[0].contentId;
      write("base.txt", "three\n");
      const after = (await diff.getChanges(root, { kind: "head" })).net[0].contentId;

      assert.ok(before, "a modified file must carry a content id");
      assert.notStrictEqual(before, after);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the scoped scan for one path reports that path's net change", async () => {
    const { root, write } = makeRepo();
    try {
      write("base.txt", "two\n");
      write("other.txt", "other\n");

      const scoped = await new DiffService().changesForPath(root, ["base.txt"], null);

      assert.deepStrictEqual(
        scoped.net.map((f) => f.path),
        ["base.txt"],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

suite("Delta view — merge conflicts", () => {
  test("a conflicted file is one conflicted row and a cleanly merged file stays staged", async () => {
    const { root, git, write } = makeRepo();
    try {
      write("both.txt", "one\n");
      write("gone.txt", "one\n");
      write("clean.txt", "one\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "files"]);
      git(["checkout", "-q", "-b", "feature"]);
      write("both.txt", "feature\n");
      write("gone.txt", "feature\n");
      write("clean.txt", "feature\n");
      git(["commit", "-q", "-am", "feature"]);
      git(["checkout", "-q", "main"]);
      write("both.txt", "main\n");
      git(["rm", "-q", "gone.txt"]);
      git(["commit", "-q", "-am", "main"]);
      assert.throws(() => git(["merge", "feature"]));

      const changes = await new DiffService().getChanges(root, { kind: "head" });
      const withRoot = (files: typeof changes.staged): RepoChangedFile[] =>
        files.map((file) => ({ ...file, repoRoot: root }));
      const rows = buildDelta(root, {
        ...changes,
        staged: withRoot(changes.staged),
        unstaged: withRoot(changes.unstaged),
        committed: withRoot(changes.committed),
      });

      assert.deepStrictEqual(
        rows.map((row) => ({
          path: row.path,
          status: row.status,
          stage: row.stage,
          layers: row.layers.map((l) => `${l.group}:${l.status}`),
        })),
        [
          { path: "both.txt", status: "!", stage: "unstaged", layers: ["unstaged:!"] },
          { path: "clean.txt", status: "M", stage: "staged", layers: ["staged:M"] },
          { path: "gone.txt", status: "!", stage: "unstaged", layers: ["unstaged:!"] },
        ],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

suite("Delta view — renames", () => {
  function rowShapes(rows: DeltaFile[]): object[] {
    return rows.map((row) => ({
      path: row.path,
      oldPath: row.oldPath,
      status: row.status,
      layers: row.layers.map((l) => `${l.group}:${l.status}`),
    }));
  }

  async function liveRows(root: string, compareTo: CompareTo): Promise<DeltaFile[]> {
    const changes = await new DiffService().getChanges(root, compareTo);
    const withRoot = (files: typeof changes.staged): RepoChangedFile[] =>
      files.map((file) => ({ ...file, repoRoot: root }));
    return buildDelta(root, {
      ...changes,
      staged: withRoot(changes.staged),
      unstaged: withRoot(changes.unstaged),
      committed: withRoot(changes.committed),
    });
  }

  test("a staged rename is one renamed row when unstaged edits hide the rename from Compare To", async () => {
    const { root, git, write } = makeRepo();
    try {
      write("old.txt", "a\nb\nc\nd\ne\nf\ng\nh\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "old"]);
      git(["mv", "old.txt", "new.txt"]);
      write("new.txt", "x\ny\n");

      const rows = await liveRows(root, { kind: "head" });

      assert.deepStrictEqual(rowShapes(rows), [
        {
          path: "new.txt",
          oldPath: "old.txt",
          status: "R",
          layers: ["unstaged:M", "staged:R"],
        },
      ]);
      assert.deepStrictEqual(
        { additions: rows[0].additions, deletions: rows[0].deletions },
        { additions: 2, deletions: 8 },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file added on the branch and then renamed lists only what git diff against Compare To lists", async () => {
    const { root, git, write } = makeRepo();
    try {
      git(["checkout", "-q", "-b", "feature"]);
      write("old.txt", "a\nb\nc\nd\ne\nf\ng\nh\n");
      git(["add", "old.txt"]);
      git(["commit", "-q", "-m", "old"]);
      git(["mv", "old.txt", "new.txt"]);
      write("new.txt", "x\ny\n");
      const main: CompareTo = { kind: "ref", ref: "main" };

      assert.deepStrictEqual(
        (await liveRows(root, main)).map((row) => [row.status, row.path, row.stage]),
        [["A", "new.txt", "partial"]],
      );

      git(["add", "new.txt"]);

      assert.match(git(["diff", "--cached", "--name-status"]), /^D\told\.txt$/m);
      assert.strictEqual(git(["diff", "main", "--name-status"]), "A\tnew.txt");
      assert.deepStrictEqual(
        (await liveRows(root, main)).map((row) => [row.status, row.path, row.stage]),
        [["A", "new.txt", "staged"]],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a rename on disk that is not staged is one renamed row", async () => {
    const { root, git, write } = makeRepo();
    try {
      write("old.txt", "a\nb\nc\nd\ne\nf\ng\nh\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "old"]);
      fs.renameSync(path.join(root, "old.txt"), path.join(root, "new.txt"));
      write("new.txt", "a\nb\nc\nd\ne\nf\ng\nh\ni\n");

      const rows = await liveRows(root, { kind: "head" });

      assert.deepStrictEqual(rowShapes(rows), [
        {
          path: "new.txt",
          oldPath: "old.txt",
          status: "R",
          layers: ["unstaged:U", "unstaged:D"],
        },
      ]);
      assert.deepStrictEqual(
        { additions: rows[0].additions, deletions: rows[0].deletions },
        { additions: 1, deletions: 0 },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a committed change to the old path joins the renamed row", () => {
    const rows = buildDelta(
      REPO,
      repository(
        [
          layer("old.ts", "committed"),
          layer("new.ts", "staged", { status: "R", oldPath: "old.ts" }),
        ],
        [net("new.ts", { status: "R", oldPath: "old.ts" })],
      ).changes,
    );

    assert.deepStrictEqual(rowShapes(rows), [
      { path: "new.ts", oldPath: "old.ts", status: "R", layers: ["staged:R", "committed:M"] },
    ]);
  });

  test("the deleted old path joins the row that Compare To sees as a rename", () => {
    const rows = buildDelta(
      REPO,
      repository(
        [layer("old.ts", "unstaged", { status: "D" }), layer("new.ts", "staged", { status: "A" })],
        [net("new.ts", { status: "R", oldPath: "old.ts" })],
      ).changes,
    );

    assert.deepStrictEqual(rowShapes(rows), [
      { path: "new.ts", oldPath: "old.ts", status: "R", layers: ["unstaged:D", "staged:A"] },
    ]);
  });

  test("a new file at the old path of a rename keeps its own row", () => {
    const rows = buildDelta(
      REPO,
      repository(
        [
          layer("new.ts", "staged", { status: "R", oldPath: "old.ts" }),
          layer("old.ts", "unstaged", { status: "U" }),
        ],
        [net("new.ts", { status: "R", oldPath: "old.ts" }), net("old.ts", { status: "U" })],
      ).changes,
    );

    assert.deepStrictEqual(rowShapes(rows), [
      { path: "new.ts", oldPath: "old.ts", status: "R", layers: ["staged:R"] },
      { path: "old.ts", oldPath: undefined, status: "U", layers: ["unstaged:U"] },
    ]);
  });

  test("a renamed row opens against the old path even when its topmost layer is an edit", () => {
    const [row] = buildDelta(
      REPO,
      repository(
        [
          layer("new.ts", "unstaged"),
          layer("new.ts", "staged", { status: "R", oldPath: "old.ts" }),
        ],
        [net("new.ts", { status: "A" }), net("old.ts", { status: "D" })],
      ).changes,
    );

    const opened = DeltaArg.parse({ kind: "deltaFile", delta: row });

    assert.deepStrictEqual(
      { path: opened.path, oldPath: opened.oldPath, group: opened.group },
      { path: "new.ts", oldPath: "old.ts", group: "unstaged" },
    );
  });

  test("a renamed row opens the layer at its own path", () => {
    const opened = DeltaArg.parse({
      kind: "deltaFile",
      delta: {
        path: "new.ts",
        oldPath: "old.ts",
        layers: [
          layer("old.ts", "unstaged", { status: "D" }),
          layer("new.ts", "unstaged", { status: "U" }),
        ],
      },
    });

    assert.deepStrictEqual(
      { path: opened.path, oldPath: opened.oldPath, status: opened.status },
      { path: "new.ts", oldPath: "old.ts", status: "U" },
    );
  });
});

suite("Delta view — one row per file", () => {
  test("each row says how much of the change is staged", () => {
    const rows = buildDelta(
      REPO,
      repository(
        [
          layer("work.ts", "unstaged"),
          layer("both.ts", "staged"),
          layer("both.ts", "unstaged"),
          layer("ready.ts", "staged"),
          layer("done.ts", "committed"),
          layer("ready.ts", "committed"),
        ],
        [net("work.ts"), net("both.ts"), net("ready.ts"), net("done.ts")],
      ).changes,
    );

    assert.deepStrictEqual(
      rows.map((row) => [row.path, row.stage]),
      [
        ["both.ts", "partial"],
        ["done.ts", "committed"],
        ["ready.ts", "staged"],
        ["work.ts", "unstaged"],
      ],
    );
  });

  test("a row reports the net counts and lists its topmost layer first", () => {
    const [row] = buildDelta(
      REPO,
      repository(
        [layer("a.ts", "committed"), layer("a.ts", "unstaged")],
        [net("a.ts", { status: "A", additions: 9, deletions: 0 })],
      ).changes,
    );

    assert.deepStrictEqual(
      { status: row.status, additions: row.additions, layers: row.layers.map((l) => l.group) },
      { status: "A", additions: 9, layers: ["unstaged", "committed"] },
    );
  });

  test("a layer change that cancels out against Compare To still gets a row", () => {
    const rows = buildDelta(REPO, repository([layer("undo.ts", "unstaged")], []).changes);

    assert.deepStrictEqual(
      rows.map((row) => ({ path: row.path, additions: row.additions, deletions: row.deletions })),
      [{ path: "undo.ts", additions: 0, deletions: 0 }],
    );
  });

  test("a file added and then removed from disk gets no row", async () => {
    const { root, git, write } = makeRepo();
    try {
      write("brief.txt", "brief\n");
      git(["add", "brief.txt"]);
      fs.rmSync(path.join(root, "brief.txt"));

      const changes = await new DiffService().getChanges(root, { kind: "head" });
      const withRoot = (files: typeof changes.staged): RepoChangedFile[] =>
        files.map((file) => ({ ...file, repoRoot: root }));
      const rows = buildDelta(root, {
        ...changes,
        staged: withRoot(changes.staged),
        unstaged: withRoot(changes.unstaged),
        committed: withRoot(changes.committed),
      });

      assert.deepStrictEqual(
        rows.map((row) => row.path),
        [],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file added in a commit and then removed from disk gets no row", () => {
    const rows = buildDelta(
      REPO,
      repository(
        [
          layer("brief.ts", "committed", { status: "A" }),
          layer("brief.ts", "unstaged", { status: "D" }),
        ],
        [],
      ).changes,
    );

    assert.deepStrictEqual(rows, []);
  });
});

function deltaRow(stage: "unstaged" | "partial" | "staged" | "committed"): DeltaFile {
  const groups: Record<typeof stage, FileGroup[]> = {
    unstaged: ["unstaged"],
    partial: ["unstaged", "staged"],
    staged: ["staged"],
    committed: ["committed"],
  };
  const [row] = buildDelta(
    REPO,
    repository(
      groups[stage].map((group) => layer("src/a.ts", group)),
      [net("src/a.ts")],
    ).changes,
  );
  return row;
}

function iconFile(item: vscode.TreeItem): string | undefined {
  const icon = item.iconPath as { dark?: vscode.Uri } | undefined;
  return icon?.dark ? path.basename(icon.dark.path) : undefined;
}

suite("Delta view — rows", () => {
  test("the status letter shows whether the change is staged", () => {
    assert.deepStrictEqual(
      (["unstaged", "partial", "staged"] as const).map((stage) =>
        iconFile(deltaFileItem(deltaRow(stage), "delta", false, EXTENSION)),
      ),
      ["m-dark.svg", "m-partial-dark.svg", "m-staged-dark.svg"],
    );
    const committed = deltaFileItem(deltaRow("committed"), "delta", false, EXTENSION);
    assert.strictEqual((committed.iconPath as vscode.ThemeIcon).id, "git-commit");
  });

  test("a committed row colours its commit icon by the change status", () => {
    const colours = (["A", "M", "D", "R"] as const).map((status) => {
      const [row] = buildDelta(
        REPO,
        repository([layer("src/a.ts", "committed", { status })], [net("src/a.ts", { status })])
          .changes,
      );
      const icon = deltaFileItem(row, "delta", false, EXTENSION).iconPath as vscode.ThemeIcon;
      return [icon.id, icon.color?.id];
    });

    assert.deepStrictEqual(colours, [
      ["git-commit", "gitDecoration.addedResourceForeground"],
      ["git-commit", "gitDecoration.modifiedResourceForeground"],
      ["git-commit", "gitDecoration.deletedResourceForeground"],
      ["git-commit", "gitDecoration.renamedResourceForeground"],
    ]);
  });

  test("a row offers stage and unstage only where that would do work", () => {
    assert.deepStrictEqual(
      (["unstaged", "partial", "staged", "committed"] as const).map(
        (stage) => deltaFileItem(deltaRow(stage), "delta", false, EXTENSION).contextValue,
      ),
      [
        "deltaFile:delta:stage",
        "deltaFile:delta:stage:unstage",
        "deltaFile:delta:unstage",
        "deltaFile:delta",
      ],
    );
  });

  test("a row opens its change against Compare To and shows the net counts", () => {
    const row = deltaRow("partial");
    const item = deltaFileItem(row, "delta", false, EXTENSION);

    assert.strictEqual(item.command?.command, Commands.reviewOpenDelta);
    assert.strictEqual(item.description, "src  +5 -2");
    assert.strictEqual(item.checkboxState, undefined, "Delta mode has no seen checkbox");
  });

  test("in Review mode a seen row is greyed out like a staged row", () => {
    const row = deltaRow("committed");

    assert.strictEqual(
      iconFile(deltaFileItem(row, "review", true, EXTENSION)),
      "m-staged-dark.svg",
    );
    assert.strictEqual(iconFile(deltaFileItem(row, "review", false, EXTENSION)), "m-dark.svg");
  });

  test("a conflicted row shows the conflict icon in Delta and Review mode", () => {
    const [row] = buildDelta(
      REPO,
      repository([layer("src/a.ts", "unstaged", { status: "!" })], [net("src/a.ts")]).changes,
    );

    assert.deepStrictEqual(
      [
        deltaFileItem(row, "delta", false, EXTENSION),
        deltaFileItem(row, "review", false, EXTENSION),
        deltaFileItem(row, "review", true, EXTENSION),
      ].map(iconFile),
      ["conflict-dark.svg", "conflict-dark.svg", "conflict-dark.svg"],
    );
  });

  test("every icon a row can show is a file the extension ships", () => {
    const media = path.resolve(__dirname, "../../media/status");
    const statuses = ["A", "M", "D", "R", "C", "U", "!"] as const;
    const missing = statuses.flatMap((status) =>
      (["unstaged", "partial", "staged"] as const).flatMap((stage) => {
        const row = { ...deltaRow(stage), status };
        return [
          deltaFileItem(row, "delta", false, EXTENSION),
          deltaFileItem(row, "review", true, EXTENSION),
          deltaFileItem(row, "review", false, EXTENSION),
        ]
          .map(iconFile)
          .filter((file): file is string => file !== undefined)
          .filter((file) => !fs.existsSync(path.join(media, file)))
          .map((file) => `${status}/${stage}: ${file}`);
      }),
    );

    assert.deepStrictEqual(missing, []);
  });

  test("in Review mode a row has a seen checkbox and no stage actions", () => {
    const row = deltaRow("unstaged");
    const seen = deltaFileItem(row, "review", true, EXTENSION);
    const unseen = deltaFileItem(row, "review", false, EXTENSION);

    assert.strictEqual(seen.contextValue, "deltaFile:review");
    assert.strictEqual(seen.checkboxState, vscode.TreeItemCheckboxState.Checked);
    assert.strictEqual(unseen.checkboxState, vscode.TreeItemCheckboxState.Unchecked);
  });
});

suite("Delta view — command arguments", () => {
  test("a Delta row opens its topmost layer", () => {
    const row = deltaRow("partial");

    assert.strictEqual(DeltaArg.parse(row).group, "unstaged");
    assert.strictEqual(DeltaArg.parse({ kind: "deltaFile", delta: row }).group, "unstaged");
    assert.strictEqual(FileArg.parse({ kind: "deltaFile", delta: row }).path, "src/a.ts");
  });

  test("stage and unstage on a Delta row or folder act on every layer below it", () => {
    const row = deltaRow("partial");
    const [folder] = buildFileTree([row]);

    assert.deepStrictEqual(
      FilesArg.parse({ kind: "deltaFile", delta: row }).map((f) => f.group),
      ["unstaged", "staged"],
    );
    assert.deepStrictEqual(
      FilesArg.parse({ kind: "deltaFolder", repoRoot: REPO, entry: folder }).map((f) => f.group),
      ["unstaged", "staged"],
    );
  });

  test("Stage All on the section or a repository row names its target", () => {
    assert.deepStrictEqual(BulkTargetArg.parse({ kind: "section", id: "files" }), {
      changesetId: undefined,
      repoRoot: undefined,
    });
    assert.deepStrictEqual(
      BulkTargetArg.parse({ kind: "repository", repository: { repoRoot: REPO } }),
      { changesetId: undefined, repoRoot: REPO },
    );
  });
});

suite("Review mode — seen files", () => {
  test("a file marked seen goes back to unseen when its content changes", async () => {
    const seen = new SeenFiles(new MemoryMemento());
    const row = deltaRow("unstaged");

    await seen.setSeen([row], true);

    assert.strictEqual(seen.isSeen(row), true);
    assert.strictEqual(seen.isSeen({ ...row, contentId: "HEAD:other-blob" }), false);
    await seen.setSeen([row], false);
    assert.strictEqual(seen.isSeen(row), false);
  });
});

interface TreeUnderTest {
  getChildren(node?: unknown): Array<{ kind: string }>;
  getTreeItem(node: unknown): vscode.TreeItem;
  getParent(node: unknown): unknown;
  onCheckboxes(items: ReadonlyArray<[unknown, vscode.TreeItemCheckboxState]>): Promise<void>;
}

function treeIn(
  mode: ChangesMode,
  seen: SeenFiles,
  repo: RepositoryReviewState,
  layout: FileLayout = "tree",
  fileScope: FileScope = "changed",
  fileFilter: FileFilter = NO_FILE_FILTER,
): TreeUnderTest {
  const state: ReviewState = {
    compareTo: { kind: "head" },
    layout,
    mode,
    fileScope,
    fileFilter,
    repositories: [repo],
  };
  return Object.assign(Object.create(MainTreeProvider.prototype), {
    review: {
      getState: () => state,
      isSessionActive: () => false,
      hasComments: () => false,
      activeFile: () => undefined,
    },
    seen,
    extensionUri: EXTENSION,
    agents: { allSessions: () => [] },
    plan: { hasPendingPlan: () => false },
    installStatus: { prompt: () => undefined },
  }) as TreeUnderTest;
}

function filesSection(tree: TreeUnderTest): { kind: string; description?: string } {
  const section = tree
    .getChildren()
    .find((node) => node.kind === "section" && (node as { id?: string }).id === "files");
  assert.ok(section, "the Changed Files section must be listed");
  return section;
}

suite("File filter — every view mode", () => {
  const exclude: FileFilter = { include: "", exclude: "*.test.*,dist/", enabled: true };
  const repo = repository(
    [
      layer("src/a.ts", "unstaged"),
      layer("src/a.test.ts", "unstaged"),
      layer("src/b.ts", "staged"),
      layer("dist/out.js", "staged"),
      layer("dist/old.js", "committed"),
    ],
    [
      net("src/a.ts"),
      net("src/a.test.ts"),
      net("src/b.ts"),
      net("dist/out.js"),
      net("dist/old.js"),
    ],
    ["README.md", "dist/map.js", "src/a.ts", "src/a.test.ts", "src/b.ts"],
  );
  const pathOf = (node: unknown): string => {
    const row = node as { file?: { path: string }; delta?: { path: string } };
    return row.file?.path ?? row.delta?.path ?? "";
  };

  test("Staging mode lists only the matching files in each group", () => {
    const tree = treeIn(
      "staging",
      new SeenFiles(new MemoryMemento()),
      repo,
      "flat",
      "changed",
      exclude,
    );
    const groups = tree.getChildren(filesSection(tree));

    assert.deepStrictEqual(
      groups.map((group) => [tree.getTreeItem(group).label, tree.getChildren(group).map(pathOf)]),
      [
        ["Staged", ["src/b.ts"]],
        ["Working Tree", ["src/a.ts"]],
      ],
    );
  });

  test("Delta mode lists only the matching files", () => {
    const tree = treeIn(
      "delta",
      new SeenFiles(new MemoryMemento()),
      repo,
      "flat",
      "changed",
      exclude,
    );

    assert.deepStrictEqual(tree.getChildren(filesSection(tree)).map(pathOf), [
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  test("Review mode counts only the matching files as seen progress", () => {
    const tree = treeIn(
      "review",
      new SeenFiles(new MemoryMemento()),
      repo,
      "flat",
      "changed",
      exclude,
    );

    assert.deepStrictEqual(tree.getChildren(filesSection(tree)).map(pathOf), [
      "src/a.ts",
      "src/b.ts",
    ]);
    assert.strictEqual(filesSection(tree).description, "HEAD · 0/2 seen · Filtered");
  });

  test("All Files hides the unchanged files that do not match", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "flat", "all", exclude);

    assert.deepStrictEqual(tree.getChildren(filesSection(tree)).map(pathOf), [
      "README.md",
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  test("an include pattern keeps only the files it names", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "flat", "changed", {
      include: "dist",
      exclude: "",
      enabled: true,
    });

    assert.deepStrictEqual(tree.getChildren(filesSection(tree)).map(pathOf), [
      "dist/old.js",
      "dist/out.js",
    ]);
  });

  test("the section says a filter is on and shows its patterns", () => {
    const tree = treeIn(
      "delta",
      new SeenFiles(new MemoryMemento()),
      repo,
      "flat",
      "changed",
      exclude,
    );
    const section = filesSection(tree);

    assert.strictEqual(section.description, "HEAD · Filtered");
    assert.strictEqual(tree.getTreeItem(section).tooltip, "Files to exclude: *.test.*,dist/");
  });

  test("a disabled filter lists every file and does not say Filtered", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "flat", "changed", {
      ...exclude,
      enabled: false,
    });
    const section = filesSection(tree);

    assert.deepStrictEqual(tree.getChildren(section).map(pathOf), [
      "dist/old.js",
      "dist/out.js",
      "src/a.test.ts",
      "src/a.ts",
      "src/b.ts",
    ]);
    assert.strictEqual(section.description, "HEAD");
    assert.strictEqual(tree.getTreeItem(section).tooltip, undefined);
  });

  test("a filter that hides every change says so", () => {
    const tree = treeIn("staging", new SeenFiles(new MemoryMemento()), repo, "tree", "changed", {
      include: "*.md",
      exclude: "",
      enabled: true,
    });

    assert.deepStrictEqual(
      tree.getChildren(filesSection(tree)).map((node) => tree.getTreeItem(node).label),
      ["No changes match the filter"],
    );
  });

  test("Stage All, Unstage All and Discard All act only on the matching files", async () => {
    const calls: Array<[string, string[]]> = [];
    const record =
      (name: string) =>
      (files: RepoChangedFile[]): Promise<void> => {
        calls.push([name, files.map((file) => file.path)]);
        return Promise.resolve();
      };
    const controller = Object.assign(Object.create(ReviewController.prototype), {
      fileFilter: exclude,
      repositoryStates: new Map([[REPO, repo]]),
      stageFiles: record("stage"),
      unstageFiles: record("unstage"),
      discardFiles: record("discard"),
    }) as {
      stageAll(target: BulkTargetArg): Promise<void>;
      unstageAll(target: BulkTargetArg): Promise<void>;
      discardAll(target: BulkTargetArg): Promise<void>;
    };
    const target = BulkTargetArg.parse({ repoRoot: REPO });

    await controller.stageAll(target);
    await controller.unstageAll(target);
    await controller.discardAll(target);

    assert.deepStrictEqual(calls, [
      ["stage", ["src/a.ts"]],
      ["unstage", ["src/b.ts"]],
      ["discard", ["src/a.ts"]],
    ]);
  });

  const renamedOutOfTests = repository(
    [
      layer("src/old.test.ts", "unstaged", { status: "D" }),
      layer("src/new.ts", "unstaged", { status: "U" }),
    ],
    [net("src/new.ts", { status: "R", oldPath: "src/old.test.ts" })],
  );
  const deltaRows = (tree: TreeUnderTest): object[] =>
    tree.getChildren(filesSection(tree)).map((node) => {
      const { delta } = node as unknown as { delta: DeltaFile };
      return {
        path: delta.path,
        oldPath: delta.oldPath,
        status: delta.status,
        layers: delta.layers.map((l) => `${l.path}:${l.status}`),
      };
    });

  test("a rename whose new path matches keeps its old path in the same row", () => {
    const tree = treeIn(
      "delta",
      new SeenFiles(new MemoryMemento()),
      renamedOutOfTests,
      "flat",
      "changed",
      exclude,
    );

    assert.deepStrictEqual(deltaRows(tree), [
      {
        path: "src/new.ts",
        oldPath: "src/old.test.ts",
        status: "R",
        layers: ["src/old.test.ts:D", "src/new.ts:U"],
      },
    ]);
  });

  test("a rename whose new path is hidden hides its old path too", () => {
    const renamedIntoTests = repository(
      [
        layer("src/old.ts", "unstaged", { status: "D" }),
        layer("src/new.test.ts", "unstaged", { status: "U" }),
      ],
      [net("src/new.test.ts", { status: "R", oldPath: "src/old.ts" })],
    );
    const tree = treeIn(
      "staging",
      new SeenFiles(new MemoryMemento()),
      renamedIntoTests,
      "flat",
      "changed",
      exclude,
    );

    assert.deepStrictEqual(
      tree.getChildren(filesSection(tree)).map((node) => tree.getTreeItem(node).label),
      ["No changes match the filter"],
    );
  });

  test("Stage All stages both halves of a rename whose new path matches", async () => {
    const staged: string[] = [];
    const controller = Object.assign(Object.create(ReviewController.prototype), {
      fileFilter: exclude,
      repositoryStates: new Map([[REPO, renamedOutOfTests]]),
      stageFiles: (files: RepoChangedFile[]) => {
        staged.push(...files.map((file) => file.path));
        return Promise.resolve();
      },
    }) as { stageAll(target: BulkTargetArg): Promise<void> };

    await controller.stageAll(BulkTargetArg.parse({ repoRoot: REPO }));

    assert.deepStrictEqual(staged, ["src/old.test.ts", "src/new.ts"]);
  });

  test("the view badge counts only the matching uncommitted files", () => {
    const tree = treeIn(
      "delta",
      new SeenFiles(new MemoryMemento()),
      repo,
      "flat",
      "changed",
      exclude,
    );
    const view = { badge: undefined as vscode.ViewBadge | undefined };
    Object.assign(tree, { view });

    (tree as unknown as { updateBadge(): void }).updateBadge();

    assert.strictEqual(view.badge?.value, 2);
  });
});

suite("Review mode — tree", () => {
  const repo = repository(
    [layer("src/a.ts", "unstaged"), layer("src/b.ts", "staged"), layer("top.ts", "unstaged")],
    [net("src/a.ts"), net("src/b.ts"), net("top.ts")],
  );

  test("ticking a folder marks every file below it as seen", async () => {
    const seen = new SeenFiles(new MemoryMemento());
    const tree = treeIn("review", seen, repo);
    const section = filesSection(tree);
    const [folder] = tree.getChildren(section);

    await tree.onCheckboxes([[folder, vscode.TreeItemCheckboxState.Checked]]);

    assert.strictEqual(folder.kind, "deltaFolder");
    assert.strictEqual(
      tree.getTreeItem(folder).checkboxState,
      vscode.TreeItemCheckboxState.Checked,
    );
    assert.deepStrictEqual(
      buildDelta(REPO, repo.changes).map((row) => [row.path, seen.isSeen(row)]),
      [
        ["src/a.ts", true],
        ["src/b.ts", true],
        ["top.ts", false],
      ],
    );
    assert.strictEqual(filesSection(tree).description, "HEAD · 2/3 seen");
  });

  test("ticking a folder collapses it and unticking it expands it again", async () => {
    const seen = new SeenFiles(new MemoryMemento());
    const tree = treeIn("review", seen, repo);
    const [folder] = tree.getChildren(filesSection(tree));
    const unseenItem = tree.getTreeItem(folder);

    await tree.onCheckboxes([[folder, vscode.TreeItemCheckboxState.Checked]]);
    const seenItem = tree.getTreeItem(folder);

    assert.strictEqual(unseenItem.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    assert.strictEqual(seenItem.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.notStrictEqual(
      seenItem.id,
      unseenItem.id,
      "VS Code keeps a row's expand state by id, so a seen folder needs its own id to collapse",
    );

    await tree.onCheckboxes([[folder, vscode.TreeItemCheckboxState.Unchecked]]);
    const unticked = tree.getTreeItem(folder);

    assert.strictEqual(unticked.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    assert.strictEqual(unticked.id, unseenItem.id);
  });

  test("a folder stays expanded outside Review mode", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo);
    const [folder] = tree.getChildren(filesSection(tree));

    assert.strictEqual(
      tree.getTreeItem(folder).collapsibleState,
      vscode.TreeItemCollapsibleState.Expanded,
    );
  });

  test("the Changed Files checkbox is ticked only when every file is seen, and ticks them all", async () => {
    const seen = new SeenFiles(new MemoryMemento());
    const tree = treeIn("review", seen, repo);
    const sectionBox = (): vscode.TreeItemCheckboxState | undefined =>
      tree.getTreeItem(filesSection(tree)).checkboxState as vscode.TreeItemCheckboxState;
    const rows = buildDelta(REPO, repo.changes);

    assert.strictEqual(sectionBox(), vscode.TreeItemCheckboxState.Unchecked);
    await seen.setSeen(rows.slice(0, 1), true);
    assert.strictEqual(sectionBox(), vscode.TreeItemCheckboxState.Unchecked);

    await tree.onCheckboxes([[filesSection(tree), vscode.TreeItemCheckboxState.Checked]]);
    assert.strictEqual(sectionBox(), vscode.TreeItemCheckboxState.Checked);
    assert.ok(
      rows.every((row) => seen.isSeen(row)),
      "ticking the section marks every file seen",
    );

    await tree.onCheckboxes([[filesSection(tree), vscode.TreeItemCheckboxState.Unchecked]]);
    assert.ok(
      rows.every((row) => !seen.isSeen(row)),
      "unticking the section marks every file unseen",
    );
  });

  test("the Changed Files row has no checkbox outside Review mode", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo);

    assert.strictEqual(tree.getTreeItem(filesSection(tree)).checkboxState, undefined);
  });

  test("Delta mode lists one row per file and offers bulk stage and unstage on the section", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo);
    const section = filesSection(tree);

    assert.deepStrictEqual(
      tree.getChildren(section).map((node) => node.kind),
      ["deltaFolder", "deltaFile"],
    );
    assert.strictEqual(tree.getTreeItem(section).contextValue, "section:files:delta:stage:unstage");
  });
});

suite("All Files scope", () => {
  const repo = repository(
    [layer("src/a.ts", "unstaged"), layer("top.ts", "staged")],
    [net("src/a.ts"), net("top.ts")],
    ["docs/guide.md", "src/a.ts", "src/b.ts", "top.ts", "z.txt"],
  );
  const rowLabel = (tree: TreeUnderTest, node: unknown): string => {
    const label = tree.getTreeItem(node).label;
    return typeof label === "string" ? label : "";
  };
  const rowSummary = (tree: TreeUnderTest, node: { kind: string }): [string, string] => [
    node.kind,
    rowLabel(tree, node),
  ];

  test("the tree lists unchanged files beside the changed files", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const top = tree.getChildren(filesSection(tree));
    const src = top.find((node) => rowLabel(tree, node) === "src");
    assert.ok(src, "the src folder must be listed");

    assert.deepStrictEqual(
      top.map((node) => rowSummary(tree, node)),
      [
        ["deltaFolder", "docs"],
        ["deltaFolder", "src"],
        ["deltaFile", "top.ts"],
        ["unchangedFile", "z.txt"],
      ],
    );
    assert.deepStrictEqual(
      tree.getChildren(src).map((node) => rowSummary(tree, node)),
      [
        ["deltaFile", "a.ts"],
        ["unchangedFile", "b.ts"],
      ],
    );
  });

  test("Changed Only hides the unchanged files", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "changed");

    assert.deepStrictEqual(
      tree.getChildren(filesSection(tree)).map((node) => rowSummary(tree, node)),
      [
        ["deltaFolder", "src"],
        ["deltaFile", "top.ts"],
      ],
    );
  });

  test("in Review mode only changed files and folders that hold them have a seen checkbox", () => {
    const tree = treeIn("review", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const top = tree.getChildren(filesSection(tree));
    const [docs, src] = top;
    const [changed, unchanged] = tree.getChildren(src);

    assert.strictEqual(tree.getTreeItem(docs).checkboxState, undefined);
    assert.strictEqual(tree.getTreeItem(src).checkboxState, vscode.TreeItemCheckboxState.Unchecked);
    assert.strictEqual(
      tree.getTreeItem(changed).checkboxState,
      vscode.TreeItemCheckboxState.Unchecked,
    );
    assert.strictEqual(tree.getTreeItem(unchanged).checkboxState, undefined);
    assert.strictEqual(tree.getTreeItem(top[3]).checkboxState, undefined);
    assert.strictEqual(filesSection(tree).description, "HEAD · 0/2 seen");
  });

  test("ticking a folder marks only its changed files seen and ticks the folder", async () => {
    const seen = new SeenFiles(new MemoryMemento());
    const tree = treeIn("review", seen, repo, "tree", "all");
    const [, src] = tree.getChildren(filesSection(tree));

    await tree.onCheckboxes([[src, vscode.TreeItemCheckboxState.Checked]]);

    assert.strictEqual(tree.getTreeItem(src).checkboxState, vscode.TreeItemCheckboxState.Checked);
    assert.strictEqual(filesSection(tree).description, "HEAD · 1/2 seen");
  });

  test("a folder with no changed files is collapsed and a folder with changes is expanded", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const [docs, src] = tree.getChildren(filesSection(tree));

    assert.strictEqual(
      tree.getTreeItem(docs).collapsibleState,
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    assert.strictEqual(
      tree.getTreeItem(src).collapsibleState,
      vscode.TreeItemCollapsibleState.Expanded,
    );
    assert.strictEqual(tree.getTreeItem(docs).contextValue, "deltaFolder:delta");
  });

  test("an unchanged file opens the file and has no stage actions", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const unchanged = tree.getChildren(filesSection(tree))[3];
    const item = tree.getTreeItem(unchanged);

    assert.strictEqual(item.contextValue, "unchangedFile");
    assert.deepStrictEqual(
      [item.command?.command, (item.command?.arguments ?? []).map((uri: vscode.Uri) => uri.fsPath)],
      ["vscode.open", [vscode.Uri.file(path.join(REPO, "z.txt")).fsPath]],
    );
  });

  test("stage on a folder acts only on its changed files", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const [, src] = tree.getChildren(filesSection(tree));

    assert.deepStrictEqual(
      FilesArg.parse(src).map((file) => file.path),
      ["src/a.ts"],
    );
  });

  test("an unchanged file row names its folder as its parent", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const [docs] = tree.getChildren(filesSection(tree));
    const [guide] = tree.getChildren(docs);

    assert.strictEqual(rowLabel(tree, tree.getParent(guide)), "docs");
  });

  test("the flat layout lists every file by directory", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "flat", "all");

    assert.deepStrictEqual(
      tree.getChildren(filesSection(tree)).map((node) => rowSummary(tree, node)),
      [
        ["deltaFile", "top.ts"],
        ["unchangedFile", "z.txt"],
        ["unchangedFile", "guide.md"],
        ["deltaFile", "a.ts"],
        ["unchangedFile", "b.ts"],
      ],
    );
  });

  test("a folder that holds a changed file is marked M and other rows have no mark", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const top = tree.getChildren(filesSection(tree));
    const [docs, src] = top;
    const [, unchangedInSrc] = tree.getChildren(src);
    const mark = (node: unknown): string | undefined => {
      const uri = tree.getTreeItem(node).resourceUri;
      return uri && treeDecoration(uri)?.badge;
    };

    assert.deepStrictEqual(
      [mark(src), mark(docs), mark(unchangedInSrc), mark(top[3])],
      ["M", undefined, undefined, undefined],
    );
  });

  test("tree rows are not file URIs, so git decorations such as incoming changes do not show", () => {
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "tree", "all");
    const [docs, src] = tree.getChildren(filesSection(tree));
    const [, unchangedInSrc] = tree.getChildren(src);

    assert.deepStrictEqual(
      [docs, src, unchangedInSrc].map((node) => tree.getTreeItem(node).resourceUri?.scheme),
      ["paireto-tree", "paireto-tree", "paireto-tree"],
    );
    assert.strictEqual(treeDecoration(vscode.Uri.file(path.join(REPO, "src"))), undefined);
  });

  test("the file list holds tracked and untracked files but not ignored ones", async () => {
    const { root, git, write } = makeRepo();
    write(".gitignore", "*.log\n");
    write("src/new.ts", "x\n");
    write("debug.log", "x\n");
    git(["add", ".gitignore"]);

    const files = await new DiffService().listFiles(root);

    assert.deepStrictEqual(files.sort(), [".gitignore", "base.txt", "src/new.ts"]);
  });
});

interface RevealedNode {
  kind: string;
  file?: RepoChangedFile;
  row?: { path: string };
}

interface RevealTree extends TreeUnderTest {
  revealActiveFile(): Promise<void>;
  syncActiveFile(): void;
}

function revealTreeIn(
  mode: ChangesMode,
  repo: RepositoryReviewState,
  options: { layout?: FileLayout; guided?: GuidedReviewState; fileScope?: FileScope } = {},
): {
  tree: RevealTree;
  focus: (file: ActiveFile | undefined) => void;
  revealed: Array<{ node: RevealedNode; options: unknown }>;
  fires: () => number;
} {
  const state: ReviewState = {
    compareTo: { kind: "head" },
    layout: options.layout ?? "tree",
    mode,
    fileScope: options.fileScope ?? "changed",
    fileFilter: NO_FILE_FILTER,
    repositories: [repo],
    guided: options.guided,
  };
  let active: ActiveFile | undefined;
  let fired = 0;
  const revealed: Array<{ node: RevealedNode; options: unknown }> = [];
  const tree = Object.assign(Object.create(MainTreeProvider.prototype), {
    review: {
      getState: () => state,
      isSessionActive: () => false,
      hasComments: () => false,
      activeFile: () => active,
    },
    seen: new SeenFiles(new MemoryMemento()),
    extensionUri: EXTENSION,
    agents: { allSessions: () => [] },
    plan: { hasPendingPlan: () => false },
    installStatus: { prompt: () => undefined },
    emitter: { fire: () => (fired += 1) },
    view: {
      reveal: (node: RevealedNode, revealOptions: unknown) => {
        revealed.push({ node, options: revealOptions });
        return Promise.resolve();
      },
    },
  }) as RevealTree;
  return {
    tree,
    focus: (file) => (active = file),
    revealed,
    fires: () => fired,
  };
}

suite("Active file", () => {
  const repo = repository(
    [
      layer("src/a.ts", "unstaged"),
      layer("src/both.ts", "staged"),
      layer("src/both.ts", "unstaged"),
    ],
    [net("src/a.ts"), net("src/both.ts")],
  );
  const labelOf = (tree: TreeUnderTest, node: unknown): string => {
    const label = tree.getTreeItem(node).label;
    return typeof label === "string" ? label : "";
  };
  const listing = (tree: TreeUnderTest, node?: unknown): string[] =>
    tree.getChildren(node).map((child) => `${child.kind} ${labelOf(tree, child)}`);

  test("a file outside the diff is listed in its folder without revealing it", () => {
    const { tree, focus, revealed } = revealTreeIn("delta", repo);
    focus({ repoRoot: REPO, path: "src/other.ts" });

    const [src] = tree.getChildren(filesSection(tree));

    assert.deepStrictEqual(listing(tree, src), [
      "deltaFile a.ts",
      "deltaFile both.ts",
      "unchangedFile other.ts",
    ]);
    assert.deepStrictEqual(revealed, []);
  });

  test("a folder that holds only the active file is expanded", () => {
    const { tree, focus } = revealTreeIn("delta", repo);
    focus({ repoRoot: REPO, path: "docs/guide.md" });

    const [docs] = tree.getChildren(filesSection(tree));

    assert.strictEqual(labelOf(tree, docs), "docs");
    assert.strictEqual(
      tree.getTreeItem(docs).collapsibleState,
      vscode.TreeItemCollapsibleState.Expanded,
    );
    assert.deepStrictEqual(listing(tree, docs), ["unchangedFile guide.md"]);
  });

  test("in All Files a folder keeps its row when the active file moves in and out of it", () => {
    const allFiles = repository(
      [layer("src/a.ts", "unstaged")],
      [net("src/a.ts")],
      ["docs/guide.md", "docs/intro.md", "notes/todo.md", "src/a.ts"],
    );
    const { tree, focus } = revealTreeIn("delta", allFiles, { fileScope: "all" });
    const folderRows = (): Array<
      [string | undefined, vscode.TreeItemCollapsibleState | undefined]
    > =>
      tree
        .getChildren(filesSection(tree))
        .filter((node) => labelOf(tree, node) !== "src")
        .map((node) => {
          const item = tree.getTreeItem(node);
          return [item.id, item.collapsibleState];
        });

    focus({ repoRoot: REPO, path: "src/a.ts" });
    const elsewhere = folderRows();
    focus({ repoRoot: REPO, path: "docs/guide.md" });
    const inDocs = folderRows();
    focus({ repoRoot: REPO, path: "notes/todo.md" });
    const inNotes = folderRows();

    assert.deepStrictEqual(inDocs, elsewhere);
    assert.deepStrictEqual(inNotes, elsewhere);
  });

  test("the file goes away when focus moves to another file", () => {
    const { tree, focus } = revealTreeIn("delta", repo);
    focus({ repoRoot: REPO, path: "docs/guide.md" });
    assert.deepStrictEqual(listing(tree, filesSection(tree)), [
      "deltaFolder docs",
      "deltaFolder src",
    ]);

    focus({ repoRoot: REPO, path: "src/a.ts" });
    assert.deepStrictEqual(listing(tree, filesSection(tree)), ["deltaFolder src"]);

    focus(undefined);
    assert.deepStrictEqual(listing(tree, filesSection(tree)), ["deltaFolder src"]);
  });

  test("the tree redraws only when the active file changes", () => {
    const { tree, focus, fires } = revealTreeIn("delta", repo);

    focus({ repoRoot: REPO, path: "src/other.ts" });
    tree.syncActiveFile();
    tree.syncActiveFile();
    focus({ repoRoot: REPO, path: "src/a.ts" });
    tree.syncActiveFile();
    focus(undefined);
    tree.syncActiveFile();

    assert.strictEqual(fires(), 3);
  });

  test("with no changes the active file is listed under No changes", () => {
    const { tree, focus } = revealTreeIn("delta", repository([], []), { layout: "flat" });
    focus({ repoRoot: REPO, path: "z.txt" });

    assert.deepStrictEqual(listing(tree, filesSection(tree)), [
      "placeholder No changes",
      "unchangedFile z.txt",
    ]);
  });

  test("in Review mode the active file has no seen checkbox and does not count", () => {
    const { tree, focus } = revealTreeIn("review", repo, { layout: "flat" });
    focus({ repoRoot: REPO, path: "src/other.ts" });

    const row = tree.getChildren(filesSection(tree)).find((node) => node.kind === "unchangedFile");

    assert.strictEqual(tree.getTreeItem(row).checkboxState, undefined);
    assert.strictEqual(filesSection(tree).description, "HEAD · 0/2 seen");
  });

  test("in Staging mode a file outside the diff is not listed", async () => {
    const { tree, focus, revealed } = revealTreeIn("staging", repo);
    focus({ repoRoot: REPO, path: "src/other.ts" });

    assert.deepStrictEqual(listing(tree, filesSection(tree)), [
      "group Staged",
      "group Working Tree",
    ]);

    await tree.revealActiveFile();

    assert.deepStrictEqual(revealed, []);
  });

  test("in Staging mode with no changes the active file is not listed", () => {
    const { tree, focus } = revealTreeIn("staging", repository([], []));
    focus({ repoRoot: REPO, path: "z.txt" });

    assert.deepStrictEqual(listing(tree, filesSection(tree)), ["placeholder No changes"]);
  });

  test("Reveal Active File selects and focuses a changed file's row", async () => {
    const { tree, focus, revealed } = revealTreeIn("delta", repo);
    focus({ repoRoot: REPO, path: "src/a.ts" });

    await tree.revealActiveFile();

    assert.deepStrictEqual(
      revealed.map(({ node, options }) => [node.kind, labelOf(tree, node), options]),
      [["deltaFile", "a.ts", { select: true, focus: true }]],
    );
  });

  test("Reveal Active File selects a file outside the diff in its folder", async () => {
    const { tree, focus, revealed } = revealTreeIn("delta", repo);
    focus({ repoRoot: REPO, path: "src/other.ts" });

    await tree.revealActiveFile();

    assert.deepStrictEqual(
      revealed.map(({ node }) => [node.kind, labelOf(tree, node)]),
      [["unchangedFile", "other.ts"]],
    );
    assert.strictEqual(labelOf(tree, tree.getParent(revealed[0].node)), "src");
  });

  test("in Staging mode Reveal Active File picks the row in the active diff's group", async () => {
    const { tree, focus, revealed } = revealTreeIn("staging", repo);
    focus({ repoRoot: REPO, path: "src/both.ts", group: "staged" });
    await tree.revealActiveFile();
    focus({ repoRoot: REPO, path: "src/both.ts" });
    await tree.revealActiveFile();

    assert.deepStrictEqual(
      revealed.map(({ node }) => [node.kind, node.file?.group]),
      [
        ["file", "staged"],
        ["file", "unstaged"],
      ],
    );
  });

  test("with a Review Plan open the file's changeset row is revealed", async () => {
    const guided: GuidedReviewState = {
      repoRoot: REPO,
      compareTo: { kind: "head" },
      fileTotal: 1,
      missingTotal: 0,
      changesets: [
        {
          id: "one",
          title: "One",
          description: "",
          files: [{ changesetId: "one", path: "src/a.ts", file: repo.changes.unstaged[0] }],
          missingCount: 0,
          stageableCount: 1,
          unstageableCount: 0,
        },
      ],
    };
    const { tree, focus, revealed } = revealTreeIn("delta", repo, { guided });
    focus({ repoRoot: REPO, path: "src/a.ts" });

    await tree.revealActiveFile();

    assert.deepStrictEqual(
      revealed.map(({ node }) => [node.kind, node.row?.path]),
      [["changesetFile", "src/a.ts"]],
    );
  });

  test("nothing is revealed when no file has focus", async () => {
    const { tree, revealed } = revealTreeIn("delta", repo);

    await tree.revealActiveFile();

    assert.deepStrictEqual(revealed, []);
  });

  test("the active file is read from a plain editor tab", async () => {
    const { root, write } = makeRepo();
    write("src/plain.ts", "x\n");
    const controller = Object.assign(Object.create(ReviewController.prototype), {
      openDiffs: new Map(),
      roots: {
        gitRootForPath: (target: string) =>
          target.startsWith(root) ? { repoRoot: root, displayName: "repo" } : undefined,
      },
    }) as { activeFile(): ActiveFile | undefined };
    const document = await vscode.workspace.openTextDocument(path.join(root, "src/plain.ts"));
    await vscode.window.showTextDocument(document);
    try {
      assert.deepStrictEqual(controller.activeFile(), { repoRoot: root, path: "src/plain.ts" });
    } finally {
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    }
  });
});

suite("Flat layout order", () => {
  const paths = [
    "src/views/b.ts",
    "src/a.ts",
    "README.md",
    "src/z.ts",
    "src/views/a.ts",
    "docs/x.md",
  ];
  const ordered = [
    "README.md",
    "docs/x.md",
    "src/a.ts",
    "src/z.ts",
    "src/views/a.ts",
    "src/views/b.ts",
  ];
  const rowPath = (node: unknown): string =>
    (node as { file?: { path: string }; delta?: { path: string } }).file?.path ??
    (node as { delta: { path: string } }).delta.path;

  test("Staging mode lists a group's files by directory path, then file name", () => {
    const repo = repository(
      paths.map((p) => layer(p, "unstaged")),
      paths.map((p) => net(p)),
    );
    const tree = treeIn("staging", new SeenFiles(new MemoryMemento()), repo, "flat");
    const [group] = tree.getChildren(filesSection(tree));

    assert.deepStrictEqual(tree.getChildren(group).map(rowPath), ordered);
  });

  test("Delta mode lists files by directory path, then file name", () => {
    const repo = repository(
      paths.map((p) => layer(p, "unstaged")),
      paths.map((p) => net(p)),
    );
    const tree = treeIn("delta", new SeenFiles(new MemoryMemento()), repo, "flat");

    assert.deepStrictEqual(tree.getChildren(filesSection(tree)).map(rowPath), ordered);
  });
});

interface ViewModePicker {
  pickViewMode(): void;
}

interface SavedViewMode {
  mode?: ChangesMode;
  layout?: FileLayout;
  fileScope?: FileScope;
  fileFilter?: FileFilter;
}

function controllerWith(
  mode: ChangesMode,
  layout: FileLayout,
  fileScope: FileScope = "changed",
  fileFilter: FileFilter = NO_FILE_FILTER,
  history: Record<FileFilterField, string[]> = { include: [], exclude: [] },
): {
  controller: ViewModePicker;
  saved: SavedViewMode;
  fired: () => number;
  refreshes: () => number;
  remembered: Array<[FileFilterField, string]>;
} {
  const saved: SavedViewMode = {};
  const remembered: Array<[FileFilterField, string]> = [];
  let fires = 0;
  let refreshes = 0;
  const controller = Object.assign(Object.create(ReviewController.prototype), {
    mode,
    layout,
    fileScope,
    fileFilter,
    refresh: () => {
      refreshes += 1;
      return Promise.resolve();
    },
    store: {
      setFileScope: (value: FileScope) => {
        saved.fileScope = value;
        return Promise.resolve();
      },
      setMode: (value: ChangesMode) => {
        saved.mode = value;
        return Promise.resolve();
      },
      setLayout: (value: FileLayout) => {
        saved.layout = value;
        return Promise.resolve();
      },
      setFileFilter: (value: FileFilter) => {
        saved.fileFilter = value;
        return Promise.resolve();
      },
      getFileFilterHistory: (field: FileFilterField) => history[field],
      addFileFilterHistory: (field: FileFilterField, patterns: string) => {
        remembered.push([field, patterns]);
        return Promise.resolve();
      },
    },
    changeEmitter: { fire: () => (fires += 1) },
  }) as ViewModePicker;
  return { controller, saved, fired: () => fires, refreshes: () => refreshes, remembered };
}

interface OpenedPicker {
  pick: vscode.QuickPick<ViewModeItem>;
  activeOnOpen: string[];
  hidden: () => boolean;
  latest: () => vscode.QuickPick<ViewModeItem>;
  submenus: vscode.QuickPick<vscode.QuickPickItem>[];
}

async function withPicker(
  controller: ViewModePicker,
  run: (opened: OpenedPicker) => Promise<void>,
): Promise<void> {
  const original = vscode.window.createQuickPick;
  let opened: OpenedPicker | undefined;
  let latest: vscode.QuickPick<ViewModeItem> | undefined;
  const submenus: vscode.QuickPick<vscode.QuickPickItem>[] = [];
  const closed = new Set<vscode.QuickPick<ViewModeItem>>();
  vscode.window.createQuickPick = (<T extends vscode.QuickPickItem>() => {
    const pick = original<ViewModeItem>();
    let hidden = false;
    pick.onDidHide(() => {
      hidden = true;
      closed.add(pick);
    });
    const show = pick.show.bind(pick);
    pick.show = () => {
      show();
      if (pick.title !== "View Modes") {
        submenus.push(pick);
        return;
      }
      latest = pick;
      opened ??= {
        pick,
        activeOnOpen: pick.activeItems.map((item) => item.label),
        hidden: () => hidden,
        latest: () => latest ?? pick,
        submenus,
      };
    };
    return pick as unknown as vscode.QuickPick<T>;
  }) as typeof vscode.window.createQuickPick;
  try {
    controller.pickViewMode();
    assert.ok(opened, "the View Modes picker must open");
    await run(opened);
  } finally {
    const submenu = submenus.at(-1) as vscode.QuickPick<ViewModeItem> | undefined;
    if (submenu && !closed.has(submenu)) {
      const before = latest;
      submenu.hide();
      await until(() => latest !== before, "the View Modes picker must open again");
    }
    vscode.window.createQuickPick = original;
    latest?.hide();
  }
}

async function until(probe: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!probe()) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const labels = (items: readonly vscode.QuickPickItem[]): string[] =>
  items.map((item) => item.label);

const rows = (pick: vscode.QuickPick<vscode.QuickPickItem>): Array<[string, string | undefined]> =>
  pick.items.map((item) => [item.label, item.description]);

async function openSubmenu(
  { pick, submenus }: OpenedPicker,
  name: string,
): Promise<vscode.QuickPick<vscode.QuickPickItem>> {
  await highlight(pick, name);
  await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
  await until(() => submenus.length === 1, `the ${name} submenu must open`);
  const [submenu] = submenus;
  assert.strictEqual(submenu.title, name);
  await settled(submenu);
  return submenu;
}

async function settled<T extends vscode.QuickPickItem>(pick: vscode.QuickPick<T>): Promise<void> {
  let changedAt = Date.now();
  const sub = pick.onDidChangeActive(() => (changedAt = Date.now()));
  try {
    await until(() => Date.now() - changedAt >= 150, "the picker must settle");
  } finally {
    sub.dispose();
  }
}

async function highlight<T extends vscode.QuickPickItem>(
  pick: vscode.QuickPick<T>,
  name: string,
): Promise<void> {
  const reached = (): boolean => pick.activeItems[0]?.label.endsWith(` ${name}`) ?? false;
  await settled(pick);
  for (let step = 0; step < pick.items.length && !reached(); step++) {
    await vscode.commands.executeCommand("workbench.action.quickOpenSelectNext");
    await settled(pick);
  }
  assert.ok(reached(), `the picker must reach ${name}`);
}

async function accept(pick: vscode.QuickPick<ViewModeItem>, name: string): Promise<void> {
  await highlight(pick, name);
  await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
  await until(
    () => labels(pick.items).includes(`$(check) ${name}`),
    `${name} must be ticked after it is picked`,
  );
}

suite("View Modes control", function () {
  this.timeout(30_000);

  test("one picker offers the view, the layout and the file scope, with the current ones ticked", () => {
    assert.deepStrictEqual(
      labels(
        viewModeItems({
          mode: "delta",
          layout: "flat",
          fileScope: "all",
          fileFilter: NO_FILE_FILTER,
        }),
      ),
      [
        "View",
        "$(blank) Staging",
        "$(check) Delta",
        "$(blank) Review",
        "Layout",
        "$(blank) Tree",
        "$(check) Flat",
        "Files",
        "$(blank) Changed Only",
        "$(check) All Files",
        "Filter",
        "$(blank) Files to Include",
        "$(blank) Files to Exclude",
      ],
    );
  });

  test("every row is one line high so that the whole menu fits", () => {
    const items = viewModeItems({
      mode: "review",
      layout: "tree",
      fileScope: "changed",
      fileFilter: { include: "src/**", exclude: "*.test.*", enabled: true },
    });

    assert.deepStrictEqual(
      items.filter((item) => item.detail !== undefined).map((item) => item.label),
      [],
    );
    assert.deepStrictEqual(
      items
        .filter((item) => item.kind !== vscode.QuickPickItemKind.Separator)
        .map((item) => [item.label, item.description]),
      [
        ["$(blank) Staging", "grouped into Committed, Staged and Working Tree"],
        ["$(blank) Delta", "one row per file, with stage and unstage controls"],
        ["$(check) Review", "one row per file, ticked off as you review it"],
        ["$(check) Tree", "files nested in their folders"],
        ["$(blank) Flat", "one list, with the folder beside each name"],
        ["$(check) Changed Only", "only files that differ from Compare To"],
        ["$(blank) All Files", "the whole file tree"],
        ["$(check) Files to Include", "src/**"],
        ["$(check) Files to Exclude", "*.test.*"],
        ["$(circle-slash) Disable Filters", "show every file, keep the patterns"],
      ],
    );
  });

  test("Staging mode offers no file scope", () => {
    assert.deepStrictEqual(
      labels(
        viewModeItems({
          mode: "staging",
          layout: "tree",
          fileScope: "all",
          fileFilter: NO_FILE_FILTER,
        }),
      ),
      [
        "View",
        "$(check) Staging",
        "$(blank) Delta",
        "$(blank) Review",
        "Layout",
        "$(check) Tree",
        "$(blank) Flat",
        "Filter",
        "$(blank) Files to Include",
        "$(blank) Files to Exclude",
      ],
    );
  });

  test("picking All Files saves it and reads the file tree", async () => {
    const { controller, saved, fired, refreshes } = controllerWith("review", "tree");

    await withPicker(controller, async ({ pick }) => {
      await accept(pick, "All Files");

      assert.deepStrictEqual(saved, { fileScope: "all" });
      assert.strictEqual(refreshes(), 1);
      assert.strictEqual(fired(), 1);
    });
  });

  test("a layout change does not read the file tree again", async () => {
    const { controller, refreshes } = controllerWith("delta", "tree", "all");

    await withPicker(controller, async ({ pick }) => {
      await accept(pick, "Flat");

      assert.strictEqual(refreshes(), 0);
    });
  });

  test("the picker opens with the current view highlighted", async () => {
    await withPicker(controllerWith("review", "tree").controller, async ({ activeOnOpen }) => {
      assert.deepStrictEqual(activeOnOpen, ["$(check) Review"]);
    });
  });

  test("picking a view applies it and the picker stays open on that row", async () => {
    const { controller, saved, fired } = controllerWith("staging", "tree");

    await withPicker(controller, async ({ pick, hidden }) => {
      await accept(pick, "Review");

      assert.deepStrictEqual(saved, { mode: "review" });
      assert.strictEqual(fired(), 1);
      assert.strictEqual(hidden(), false, "the picker must stay open after a pick");
      assert.deepStrictEqual(labels(pick.activeItems), ["$(check) Review"]);
    });
  });

  test("a view and a layout can both be picked in one go", async () => {
    const { controller, saved } = controllerWith("staging", "tree");

    await withPicker(controller, async ({ pick }) => {
      await accept(pick, "Delta");
      await accept(pick, "Flat");

      assert.deepStrictEqual(saved, { mode: "delta", layout: "flat" });
      assert.deepStrictEqual(labels(pick.items), [
        "View",
        "$(blank) Staging",
        "$(check) Delta",
        "$(blank) Review",
        "Layout",
        "$(blank) Tree",
        "$(check) Flat",
        "Files",
        "$(check) Changed Only",
        "$(blank) All Files",
        "Filter",
        "$(blank) Files to Include",
        "$(blank) Files to Exclude",
      ]);
    });
  });

  test("an active filter is ticked, shows its patterns, and offers Disable Filters", () => {
    const items = viewModeItems({
      mode: "staging",
      layout: "tree",
      fileScope: "changed",
      fileFilter: { include: "", exclude: "*.test.*,dist/", enabled: true },
    });

    assert.deepStrictEqual(
      items.slice(-4).map((item) => [item.label, item.description]),
      [
        ["Filter", undefined],
        ["$(blank) Files to Include", undefined],
        ["$(check) Files to Exclude", "*.test.*,dist/"],
        ["$(circle-slash) Disable Filters", "show every file, keep the patterns"],
      ],
    );
  });

  test("a disabled filter with saved patterns offers Enable Filters and no ticks", () => {
    const items = viewModeItems({
      mode: "staging",
      layout: "tree",
      fileScope: "changed",
      fileFilter: { include: "src/**", exclude: "*.test.*", enabled: false },
    });

    assert.deepStrictEqual(
      items.slice(-4).map((item) => [item.label, item.description]),
      [
        ["Filter", undefined],
        ["$(blank) Files to Include", undefined],
        ["$(blank) Files to Exclude", undefined],
        ["$(filter) Enable Filters", "src/** · not *.test.*"],
      ],
    );
  });

  test("Files to Exclude lists the recent patterns with the current ones highlighted", async () => {
    const { controller } = controllerWith(
      "delta",
      "tree",
      "changed",
      { include: "", exclude: "*.test.*", enabled: false },
      { include: ["src/**"], exclude: ["dist/", "*.test.*"] },
    );

    await withPicker(controller, async (opened) => {
      const submenu = await openSubmenu(opened, "Files to Exclude");

      assert.deepStrictEqual(rows(submenu), [
        ["$(history) dist/", undefined],
        ["$(history) *.test.*", "current"],
        ["$(circle-slash) No patterns", undefined],
      ]);
      assert.deepStrictEqual(labels(submenu.activeItems), ["$(history) *.test.*"]);
    });
  });

  test("current patterns that are not in the history are listed first", async () => {
    const { controller } = controllerWith(
      "delta",
      "tree",
      "changed",
      { include: "src/**", exclude: "", enabled: true },
      { include: ["lib/**"], exclude: [] },
    );

    await withPicker(controller, async (opened) => {
      const submenu = await openSubmenu(opened, "Files to Include");

      assert.deepStrictEqual(rows(submenu), [
        ["$(history) src/**", "current"],
        ["$(history) lib/**", undefined],
        ["$(circle-slash) No patterns", undefined],
      ]);
    });
  });

  test("picking a recent row applies it, turns the filter on, and remembers it", async () => {
    const { controller, saved, remembered } = controllerWith(
      "delta",
      "tree",
      "changed",
      { include: "", exclude: "*.test.*", enabled: false },
      { include: [], exclude: ["dist/", "*.test.*"] },
    );

    await withPicker(controller, async (opened) => {
      const submenu = await openSubmenu(opened, "Files to Exclude");
      await highlight(submenu, "dist/");
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
      await until(() => opened.latest() !== opened.pick, "the View Modes picker must open again");

      assert.deepStrictEqual(saved.fileFilter, { include: "", exclude: "dist/", enabled: true });
      assert.deepStrictEqual(remembered, [["exclude", "dist/"]]);
      await until(
        () => labels(opened.latest().activeItems).includes("$(check) Files to Exclude"),
        "the picker must return on the edited row",
      );
    });
  });

  test("typed patterns become a new row that Enter applies and remembers", async () => {
    const { controller, saved, remembered, fired } = controllerWith("delta", "tree");

    await withPicker(controller, async (opened) => {
      const submenu = await openSubmenu(opened, "Files to Exclude");
      submenu.value = "*.test.*,dist/";
      await until(
        () => labels(submenu.activeItems).includes("$(add) *.test.*,dist/"),
        "the typed patterns must be the highlighted row",
      );
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
      await until(() => opened.latest() !== opened.pick, "the View Modes picker must open again");

      assert.deepStrictEqual(saved.fileFilter, {
        include: "",
        exclude: "*.test.*,dist/",
        enabled: true,
      });
      assert.deepStrictEqual(remembered, [["exclude", "*.test.*,dist/"]]);
      assert.ok(fired() >= 1);
    });
  });

  test("moving through the rows previews them, and Escape puts the filter back", async () => {
    const before: FileFilter = { include: "src/**", exclude: "", enabled: false };
    const { controller, remembered } = controllerWith("delta", "tree", "changed", before, {
      include: ["lib/**", "src/**"],
      exclude: [],
    });
    const current = (): FileFilter =>
      (controller as unknown as { fileFilter: FileFilter }).fileFilter;

    await withPicker(controller, async (opened) => {
      const submenu = await openSubmenu(opened, "Files to Include");
      await highlight(submenu, "lib/**");
      await until(
        () => current().include === "lib/**" && current().enabled,
        "the highlighted row must be previewed",
      );
      await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
      await until(() => opened.latest() !== opened.pick, "the View Modes picker must open again");

      assert.deepStrictEqual(current(), before);
      assert.deepStrictEqual(remembered, []);
    });
  });

  test("No patterns empties only that list", async () => {
    const { controller, saved, remembered } = controllerWith(
      "delta",
      "tree",
      "changed",
      { include: "src/**", exclude: "*.test.*", enabled: true },
      { include: ["src/**"], exclude: ["*.test.*"] },
    );

    await withPicker(controller, async (opened) => {
      const submenu = await openSubmenu(opened, "Files to Exclude");
      await highlight(submenu, "No patterns");
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
      await until(() => opened.latest() !== opened.pick, "the View Modes picker must open again");

      assert.deepStrictEqual(saved.fileFilter, { include: "src/**", exclude: "", enabled: true });
      assert.deepStrictEqual(remembered, []);
    });
  });

  test("Disable Filters and Enable Filters toggle the filter and stay on the toggle row", async () => {
    const { controller, saved } = controllerWith("review", "tree", "changed", {
      include: "src/**",
      exclude: "*.test.*",
      enabled: true,
    });

    await withPicker(controller, async ({ pick, hidden }) => {
      await highlight(pick, "Disable Filters");
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
      await until(
        () => labels(pick.activeItems).includes("$(filter) Enable Filters"),
        "the toggle row must stay highlighted as Enable Filters",
      );

      assert.deepStrictEqual(saved.fileFilter, {
        include: "src/**",
        exclude: "*.test.*",
        enabled: false,
      });
      assert.deepStrictEqual(
        pick.items.slice(-3).map((item) => item.label),
        ["$(blank) Files to Include", "$(blank) Files to Exclude", "$(filter) Enable Filters"],
      );

      await settled(pick);
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
      await until(
        () => labels(pick.activeItems).includes("$(circle-slash) Disable Filters"),
        "the toggle row must stay highlighted as Disable Filters",
      );

      assert.deepStrictEqual(saved.fileFilter, {
        include: "src/**",
        exclude: "*.test.*",
        enabled: true,
      });
      assert.strictEqual(hidden(), false, "the picker must stay open after a toggle");
    });
  });

  test("dismissing the picker changes nothing", async () => {
    const { controller, saved, fired } = controllerWith("delta", "tree");

    await withPicker(controller, async ({ pick, hidden }) => {
      pick.hide();
      await until(hidden, "the picker must close");
    });

    assert.deepStrictEqual(saved, {});
    assert.strictEqual(fired(), 0);
  });
});
