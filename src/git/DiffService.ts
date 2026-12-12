// Computes the grouped "Changes" model (Staged / Unstaged / Committed) and the base/modified content
// refs per file, plus the git write-ops (stage/unstage/discard). Uses the git CLI for exact behavior;
// the ReviewContentProvider resolves the returned ContentRefs to actual text.

import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { currentBranch, git, gitSafe, splitNul } from "./gitCli.js";
import type { CompareTo, FileGroup, FileLayout } from "../types.js";

export type FileStatus = "A" | "M" | "D" | "R" | "C" | "U" | "!";

export interface ChangedFile {
  path: string; // repo-relative (the "new" path for renames)
  oldPath?: string;
  status: FileStatus;
  group: FileGroup;
  additions: number;
  deletions: number;
}

export interface NetChange {
  path: string;
  oldPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  contentId: string;
}

export interface ScopedChanges {
  files: ChangedFile[];
  net: NetChange[];
}

export interface ChangesModel {
  staged: ChangedFile[];
  unstaged: ChangedFile[];
  committed: ChangedFile[];
  net: NetChange[];
  /** Human label for the resolved Compare-To point (e.g. "main", "merge-base"). */
  compareLabel: string;
  /** Resolved ref the committed group is diffed against, or null when Compare-To = HEAD. */
  compareRef: string | null;
}

/** A reference the content provider knows how to read. */
export type ContentRef =
  | { kind: "empty" }
  | { kind: "working" }
  | { kind: "index" }
  | { kind: "ref"; ref: string };

export interface FileSides {
  base: ContentRef;
  modified: ContentRef;
}

export interface CommitSummary {
  sha: string;
  subject: string;
}

export interface BranchCommit {
  depth: number;
  subject: string;
}

/** Replace a tab's comparison point without changing the content shown on its modified side. */
export function withBaseComparison(sides: FileSides, base: ContentRef): FileSides {
  return { base, modified: sides.modified };
}

/**
 * Which side to show in a SINGLE editor (no diff) for an add or delete — there's nothing to diff
 * against the empty side, and a two-pane diff would render a broken/empty pane (fatal for an image
 * viewer). A delete (no modified) shows the `base`; an add (no base) shows the `modified`. Returns
 * `null` when both sides have content, i.e. a real modification → keep the two-pane diff.
 */
export function singlePaneSide(sides: FileSides): "base" | "modified" | null {
  if (sides.modified.kind === "empty") {
    return "base";
  }
  if (sides.base.kind === "empty") {
    return "modified";
  }
  return null;
}

type Counts = Map<string, { additions: number; deletions: number }>;

export class DiffService {
  /** Build the grouped Changes model for the given Compare-To point. */
  async getChanges(repoRoot: string, compareTo: CompareTo): Promise<ChangesModel> {
    const resolved = await this.resolveCompareTo(repoRoot, compareTo);
    const compareRef =
      resolved.ref &&
      ((await gitSafe(repoRoot, ["merge-base", resolved.ref, "HEAD"])).trim() || resolved.ref);
    const { staged, unstaged, committed, net } = await this.scan(repoRoot, compareRef);
    const sort = (a: { path: string }, b: { path: string }): number => a.path.localeCompare(b.path);
    return {
      staged: staged.sort(sort),
      unstaged: unstaged.sort(sort),
      committed: committed.sort(sort),
      net: net.sort(sort),
      compareLabel: resolved.label,
      compareRef,
    };
  }

  async listFiles(repoRoot: string): Promise<string[]> {
    const { stdout } = await git(repoRoot, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "--deduplicate",
      "-z",
    ]);
    return splitNul(stdout);
  }

  async hasBothConflictSides(repoRoot: string, relPath: string): Promise<boolean> {
    const out = await gitSafe(repoRoot, ["ls-files", "-u", "-z", "--", `:(literal)${relPath}`]);
    const stages = new Set(splitNul(out).map((entry) => entry.split("\t")[0]?.split(" ")[2]));
    return stages.has("2") && stages.has("3");
  }

  async hasConflictMarkers(repoRoot: string, relPath: string): Promise<boolean> {
    const out = await git(repoRoot, ["diff", "--check", "--", `:(literal)${relPath}`]).then(
      (result) => result.stdout,
      (error: { stdout?: string }) => error.stdout ?? "",
    );
    return out.split("\n").some((line) => line.endsWith(": leftover conflict marker"));
  }

  /**
   * The scoped equivalent of {@link getChanges} for ONE file: the current entries for the given
   * paths (matched by path, or a rename's old path), against an already-resolved compare ref. Lets
   * openDiff sync a single file without the full model rebuild.
   */
  async changesForPath(
    repoRoot: string,
    relPaths: string[],
    compareRef: string | null,
  ): Promise<ScopedChanges> {
    const { staged, unstaged, committed, net } = await this.scan(repoRoot, compareRef, relPaths);
    return { files: [...staged, ...unstaged, ...committed], net };
  }

  /**
   * The one working-state scan behind {@link getChanges} and {@link changesForPath} — shared so the
   * groups for a path can never diverge between the tree's model and openDiff's scoped sync.
   * Optional `paths` scope the result to the given files.
   */
  private async scan(
    repoRoot: string,
    compareRef: string | null,
    paths: string[] = [],
  ): Promise<{
    staged: ChangedFile[];
    unstaged: ChangedFile[];
    committed: ChangedFile[];
    net: NetChange[];
  }> {
    const stagedArgs = ["diff", "--cached"];
    const unstagedArgs = ["diff"];
    const committedArgs = compareRef ? ["diff", compareRef, "HEAD"] : undefined;
    const netArgs = ["diff", compareRef ?? "HEAD"];
    const lineCounts = (pathspec: string[]): Promise<Counts[]> =>
      Promise.all(
        [stagedArgs, unstagedArgs, committedArgs, netArgs].map((args) =>
          args ? numstat(repoRoot, args, pathspec) : new Map(),
        ),
      );
    const unscopedCounts = paths.length === 0 ? lineCounts([]) : undefined;
    const unscopedUntracked =
      paths.length === 0
        ? gitSafe(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])
        : undefined;

    const [stagedRaw, unstagedRaw, committedAll, plainNet] = await Promise.all([
      this.listChanges(repoRoot, stagedArgs, "staged"),
      this.listChanges(repoRoot, unstagedArgs, "unstaged"),
      committedArgs
        ? this.listChanges(repoRoot, committedArgs, "committed").catch((): ChangedFile[] => [])
        : [],
      this.listChanges(repoRoot, netArgs, "unstaged").catch((): ChangedFile[] => []),
    ]);

    return withUntrackedIntent(repoRoot, mayPairUnstagedRename(plainNet, paths), async (netEnv) => {
      const netAll = netEnv
        ? await this.listChanges(repoRoot, netArgs, "unstaged", netEnv).catch(() => plainNet)
        : plainNet;

      const { staged: stagedAll, unstaged: unstagedAll } = collapseConflicts(
        stagedRaw,
        unstagedRaw,
      );
      const scoped = widenAcrossRenames(paths, [
        ...stagedAll,
        ...unstagedAll,
        ...committedAll,
        ...netAll,
      ]);
      const pathspec =
        scoped === undefined ? [] : ["--", ...[...scoped].map((p) => `:(literal)${p}`)];
      const counts = await (unscopedCounts ?? lineCounts(pathspec));
      const renamed = netAll.flatMap((f) =>
        f.oldPath !== undefined && (scoped === undefined || matchesPaths(f, scoped))
          ? [f.path, f.oldPath]
          : [],
      );
      if (netEnv && renamed.length > 0) {
        const renamedCounts = await numstat(
          repoRoot,
          netArgs,
          ["--", ...renamed.map((p) => `:(literal)${p}`)],
          netEnv,
        );
        counts[3] = new Map([...counts[3], ...renamedCounts]);
      }
      [stagedRaw, unstagedRaw, committedAll, netAll].forEach((files, index) =>
        applyCounts(files, counts[index]),
      );
      const scope = (files: ChangedFile[]): ChangedFile[] =>
        scoped === undefined ? files : files.filter((f) => matchesPaths(f, scoped));
      const staged = scope(stagedAll);
      const unstaged = scope(unstagedAll);

      const untrackedOut = await (unscopedUntracked ??
        gitSafe(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", ...pathspec]));
      const untracked = new Set(splitNul(untrackedOut));
      for (const p of untracked) {
        unstaged.push({
          path: p,
          status: "U",
          group: "unstaged",
          additions: await countLines(repoRoot, p),
          deletions: 0,
        });
      }

      const committed = scope(committedAll);
      const tracked = scope(netAll).filter((f) => !(f.status === "A" && untracked.has(f.path)));
      const listed = new Set(tracked.map((f) => f.path));
      const netFiles = [
        ...tracked,
        ...unstaged.filter((f) => f.status === "U" && !listed.has(f.path)),
      ];
      const contentIds = await hashWorkingFiles(
        repoRoot,
        netFiles.filter((f) => f.status !== "D").map((f) => f.path),
      );
      const net = netFiles.map(({ path, oldPath, status, additions, deletions }): NetChange => ({
        path,
        oldPath,
        status,
        additions,
        deletions,
        contentId: status === "D" ? "deleted" : (contentIds.get(path) ?? ""),
      }));
      return { staged, unstaged, committed, net };
    });
  }

  /** Run a name-status diff for one group. Uses {@link git} (throwing) so a transient git failure
   *  surfaces as an error rather than a spurious "no changes" — the caller keeps the last good
   *  model instead of blanking it. */
  private async listChanges(
    repoRoot: string,
    diffArgs: string[],
    group: FileGroup,
    env?: NodeJS.ProcessEnv,
  ): Promise<ChangedFile[]> {
    const nameStatus = await git(repoRoot, [...diffArgs, "--name-status", "-z"], env);
    return parseNameStatus(nameStatus.stdout, group);
  }

  /** Resolve a Compare-To descriptor to a concrete ref (null = HEAD, no committed group) + label.
   *  `knownDefaultBranch` spares a caller that resolves several descriptors at once one probe per
   *  descriptor — the picker asks for three. */
  async resolveCompareTo(
    repoRoot: string,
    compareTo: CompareTo,
    knownDefaultBranch?: string,
  ): Promise<{ ref: string | null; label: string }> {
    const defaultBranch = async (): Promise<string | undefined> =>
      knownDefaultBranch ?? (await this.defaultBranch(repoRoot));
    switch (compareTo.kind) {
      case "head":
        return { ref: null, label: "HEAD" };
      case "default": {
        const branch = await defaultBranch();
        return { ref: branch ?? null, label: branch ?? "default" };
      }
      case "mergeBase": {
        const branch = await defaultBranch();
        if (!branch) {
          return { ref: null, label: "merge-base" };
        }
        const base = (await gitSafe(repoRoot, ["merge-base", branch, "HEAD"])).trim();
        return { ref: base || branch, label: `merge-base(${branch})` };
      }
      case "stackBase": {
        const branch = await defaultBranch();
        if (!branch) {
          return { ref: null, label: "stack-base" };
        }
        const mergeBase =
          (await gitSafe(repoRoot, ["merge-base", branch, "HEAD"])).trim() || branch;
        const parent = await this.stackParent(repoRoot, mergeBase);
        // With nothing under it the branch forked from the default branch, so the merge base IS the
        // stack base — but it keeps the stack-base label so the reviewer can tell the two apart.
        if (!parent) {
          return { ref: mergeBase, label: `stack-base(${branch})` };
        }
        return { ref: parent.commit, label: `stack-base(${parent.branch})` };
      }
      case "ref":
        return { ref: compareTo.ref ?? null, label: compareTo.ref ?? "HEAD" };
    }
  }

  /** True when the repository can resolve the name to a commit. */
  async refExists(repoRoot: string, ref: string): Promise<boolean> {
    const out = await gitSafe(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return out.trim().length > 0;
  }

  async describeCommit(repoRoot: string, ref: string): Promise<CommitSummary | undefined> {
    const out = await gitSafe(repoRoot, [
      "log",
      "-1",
      "-z",
      "--format=%H%x00%s",
      `${ref}^{commit}`,
    ]);
    const [sha, subject] = splitNul(out);
    return sha ? { sha, subject: subject ?? "" } : undefined;
  }

  async commitsBelowHead(repoRoot: string, limit: number): Promise<BranchCommit[]> {
    const out = await gitSafe(repoRoot, [
      "log",
      "-z",
      "--first-parent",
      "--skip=1",
      `--max-count=${limit}`,
      "--format=%s",
      "HEAD",
    ]);
    return splitNul(out).map((subject, index) => ({ depth: index + 1, subject }));
  }

  /** The branch below this one in a stack: the nearest ancestor commit another local branch points
   *  at. Bounded by the merge base because a stack always sits above it, which keeps the walk short.
   *  `--first-parent` gives this layer's own line of commits, and a stack is built along that line.
   *  A branch merged into the layer sits off it and is work this layer took in, not the branch it
   *  was built on. */
  private async stackParent(
    repoRoot: string,
    mergeBase: string,
  ): Promise<{ commit: string; branch: string } | undefined> {
    const [log, checkedOut] = await Promise.all([
      gitSafe(repoRoot, [
        "log",
        "--first-parent",
        "--format=%H%x09%D",
        // `%D` follows the log.decorate config, and only short names can match a branch name.
        "--decorate=short",
        "--decorate-refs=refs/heads/*",
        `${mergeBase}..HEAD`,
      ]),
      currentBranch(repoRoot),
    ]);
    return pickStackBase(log, checkedOut);
  }

  /** Auto-detect the default branch (main/master/origin's HEAD), or undefined. */
  async defaultBranch(repoRoot: string): Promise<string | undefined> {
    const head = (
      await gitSafe(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    ).trim();
    if (head) {
      return head; // e.g. "origin/main"
    }
    for (const candidate of ["main", "master"]) {
      const ok = await gitSafe(repoRoot, ["rev-parse", "--verify", "--quiet", candidate]);
      if (ok.trim()) {
        return candidate;
      }
    }
    return undefined;
  }

  /** Keep wildcard lookup separate from exact validation so commit ids and revision expressions
   * remain selectable even though they are not in Git's named-ref namespace. */
  async searchRefs(repoRoot: string, query: string): Promise<string[]> {
    const fragment = query.trim();
    if (!fragment || /[[\]*?\\]/.test(fragment)) {
      return [];
    }
    const out = await gitSafe(repoRoot, [
      "for-each-ref",
      "--format=%(refname:short)%00",
      "--sort=-committerdate",
      `refs/heads/*${fragment}*`,
      `refs/remotes/*${fragment}*`,
      `refs/tags/*${fragment}*`,
    ]);
    return splitNul(out)
      .map((ref) => ref.trim())
      .filter((ref) => ref.length > 0 && !ref.endsWith("/HEAD"));
  }

  /** Resolve base/modified content refs for a file, given the committed group's compare ref. */
  fileSides(file: ChangedFile, compareRef: string | null): FileSides {
    if (file.group === "staged") {
      return wrapDeleted(file, { kind: "ref", ref: "HEAD" }, { kind: "index" });
    }
    if (file.group === "unstaged") {
      if (file.status === "U") {
        return { base: { kind: "empty" }, modified: { kind: "working" } };
      }
      return wrapDeleted(file, { kind: "index" }, { kind: "working" });
    }
    // committed
    const base: ContentRef = compareRef
      ? { kind: "ref", ref: compareRef }
      : { kind: "ref", ref: "HEAD" };
    return wrapDeleted(file, base, { kind: "ref", ref: "HEAD" });
  }

  // ── Git write-ops (operate on repo-relative paths) ─────────────────────────
  async stage(repoRoot: string, paths: string[]): Promise<void> {
    await git(repoRoot, ["add", "--", ...paths]);
  }

  async unstage(repoRoot: string, paths: string[]): Promise<void> {
    await git(repoRoot, ["restore", "--staged", "--", ...paths]);
  }

  /** Discard working-tree changes: restore tracked files; delete untracked ones. */
  async discard(repoRoot: string, files: { path: string; untracked: boolean }[]): Promise<void> {
    const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
    const untracked = files.filter((f) => f.untracked).map((f) => f.path);
    if (tracked.length) {
      await git(repoRoot, ["restore", "--", ...tracked]);
    }
    for (const p of untracked) {
      await rm(join(repoRoot, p), { force: true });
    }
  }

  /** Encode a ContentRef as the `ref` query value used in paireto-review URIs. */
  static encodeRef(ref: ContentRef): string {
    switch (ref.kind) {
      case "empty":
        return "EMPTY";
      case "working":
        return "WORKING";
      case "index":
        return "INDEX";
      case "ref":
        return ref.ref;
    }
  }

  /** Decode the provider token carried by an open diff back into its domain reference. */
  static decodeRef(ref: string): ContentRef {
    if (ref === "EMPTY") {
      return { kind: "empty" };
    }
    if (ref === "WORKING") {
      return { kind: "working" };
    }
    if (ref === "INDEX") {
      return { kind: "index" };
    }
    return { kind: "ref", ref };
  }
}

function collapseConflicts(
  staged: ChangedFile[],
  unstaged: ChangedFile[],
): { staged: ChangedFile[]; unstaged: ChangedFile[] } {
  const conflicted = new Set(unstaged.filter((f) => f.status === "!").map((f) => f.path));
  return {
    staged: staged.filter((f) => !conflicted.has(f.path)),
    unstaged: unstaged.filter((f) => !conflicted.has(f.path) || f.status === "!"),
  };
}

function mayPairUnstagedRename(net: ChangedFile[], paths: string[]): boolean {
  const deleted = new Set(net.filter((f) => f.status === "D").map((f) => f.path));
  if (deleted.size === 0) {
    return false;
  }
  if (paths.length === 0) {
    return true;
  }
  const listed = new Set(
    net.flatMap((f) => (f.oldPath === undefined ? [f.path] : [f.path, f.oldPath])),
  );
  return paths.some((p) => deleted.has(p) || !listed.has(p));
}

/** True when the file is in the scoped repo-relative path set — by its path or, for a rename, its
 *  old path (so either half of a rename pair matches). */
function matchesPaths(file: ChangedFile, paths: ReadonlySet<string>): boolean {
  return paths.has(file.path) || (file.oldPath !== undefined && paths.has(file.oldPath));
}

/** The scoped scan's effective path set: the requested paths plus, to a fixpoint, BOTH halves of
 *  every rename entry the set matches. `undefined` = unscoped. */
function widenAcrossRenames(paths: string[], entries: ChangedFile[]): Set<string> | undefined {
  if (paths.length === 0) {
    return undefined;
  }
  const widened = new Set(paths);
  const renamePairs = entries.flatMap((f) =>
    f.oldPath === undefined ? [] : [[f.path, f.oldPath]],
  );
  for (let grew = true; grew;) {
    grew = false;
    for (const [a, b] of renamePairs) {
      const matched = widened.has(a) || widened.has(b);
      if (matched && !(widened.has(a) && widened.has(b))) {
        widened.add(a);
        widened.add(b);
        grew = true;
      }
    }
  }
  return widened;
}

/** Deleted files have no modified side; everything else uses the given sides. */
function wrapDeleted(file: ChangedFile, base: ContentRef, modified: ContentRef): FileSides {
  if (file.status === "D") {
    return { base, modified: { kind: "empty" } };
  }
  if (file.status === "A" || file.status === "U") {
    return { base: { kind: "empty" }, modified };
  }
  return { base, modified };
}

/** Parse `git diff --name-status -z` output, tagging each file with its group. */
export function parseNameStatus(output: string, group: FileGroup): ChangedFile[] {
  const tokens = splitNul(output);
  const files: ChangedFile[] = [];
  let i = 0;
  while (i < tokens.length) {
    const code = tokens[i++];
    if (code === undefined || code === "") {
      continue;
    }
    const letter = code[0] as FileStatus;
    if (letter === "R" || letter === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (newPath !== undefined) {
        files.push({ path: newPath, oldPath, status: letter, group, additions: 0, deletions: 0 });
      }
    } else {
      const p = tokens[i++];
      if (p !== undefined) {
        files.push({ path: p, status: normalizeStatus(letter), group, additions: 0, deletions: 0 });
      }
    }
  }
  return files;
}

/** Read `git log --first-parent --format=%H%x09%D` output nearest-first and return the first commit
 *  that a local branch other than the checked-out one points at. Git marks the checked-out branch
 *  with an arrow, so that prefix comes off before the name is compared. The walk runs out at the
 *  merge base, where the range ends: there is no branch below, and the merge base is the comparison
 *  point instead.
 *
 *  A branch on the HEAD commit is the branch below only when the checked-out branch is known: it is
 *  then a stack layer with no commits of its own. Without that name — a detached HEAD, which is the
 *  normal state during a rebase — a branch there can be the position we sit on under another name,
 *  so the walk goes past it. */
export function pickStackBase(
  log: string,
  checkedOut: string | undefined,
): { commit: string; branch: string } | undefined {
  let seenHead = false;
  for (const line of log.split("\n")) {
    const [commit, decorations = ""] = line.split("\t");
    if (!commit) {
      continue;
    }
    const atHead = !seenHead;
    seenHead = true;
    if (atHead && checkedOut === undefined) {
      continue;
    }
    for (const decoration of decorations.split(", ")) {
      const name = decoration.replace(/^HEAD -> /, "");
      if (name !== "" && name !== "HEAD" && name !== checkedOut) {
        return { commit, branch: name };
      }
    }
  }
  return undefined;
}

async function numstat(
  repoRoot: string,
  diffArgs: string[],
  pathspec: string[],
  env?: NodeJS.ProcessEnv,
): Promise<Counts> {
  return parseNumstat(await gitSafe(repoRoot, [...diffArgs, "--numstat", "-z", ...pathspec], env));
}

async function withUntrackedIntent<T>(
  repoRoot: string,
  needed: boolean,
  run: (env: NodeJS.ProcessEnv | undefined) => Promise<T>,
): Promise<T> {
  if (!needed) {
    return run(undefined);
  }
  const dir = await mkdtemp(join(tmpdir(), "paireto-index-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    const index = (await gitSafe(repoRoot, ["rev-parse", "--git-path", "index"])).trim();
    const copied = await copyFile(resolve(repoRoot, index), env.GIT_INDEX_FILE).then(
      () => index !== "",
      () => false,
    );
    if (!copied) {
      return await run(undefined);
    }
    await gitSafe(repoRoot, ["add", "--intent-to-add", "--", "."], env);
    return await run(env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function applyCounts(files: ChangedFile[], counts: Counts): void {
  for (const f of files) {
    const c = counts.get(f.path);
    if (c) {
      f.additions = c.additions;
      f.deletions = c.deletions;
    }
  }
}

/** Parse `git diff --numstat -z` into per-path counts. */
export function parseNumstat(output: string): Counts {
  const map: Counts = new Map();
  const tokens = splitNul(output);
  for (let i = 0; i < tokens.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(tokens[i]);
    if (!m) {
      continue;
    }
    let p = m[3];
    if (p === "") {
      // rename: next two tokens are old, new paths
      i += 1;
      p = tokens[i + 1] ?? tokens[i] ?? "";
      i += 1;
    }
    map.set(p, {
      additions: m[1] === "-" ? 0 : Number(m[1]),
      deletions: m[2] === "-" ? 0 : Number(m[2]),
    });
  }
  return map;
}

const HASH_BATCH = 200;

async function hashWorkingFiles(repoRoot: string, paths: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (let start = 0; start < paths.length; start += HASH_BATCH) {
    const batch = paths.slice(start, start + HASH_BATCH);
    const hashes = (await gitSafe(repoRoot, ["hash-object", "--", ...batch])).split("\n");
    if (hashes.length < batch.length) {
      continue;
    }
    batch.forEach((path, index) => ids.set(path, hashes[index]));
  }
  return ids;
}

async function countLines(repoRoot: string, relPath: string): Promise<number> {
  try {
    const text = await readFile(join(repoRoot, relPath), "utf8");
    if (text === "") {
      return 0;
    }
    return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  } catch {
    return 0;
  }
}

function normalizeStatus(letter: string): FileStatus {
  if (letter === "A" || letter === "M" || letter === "D") {
    return letter;
  }
  if (letter === "U") {
    return "!";
  }
  return "M";
}

export type { FileLayout };
