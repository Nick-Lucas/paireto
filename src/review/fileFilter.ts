import picomatch from "picomatch";

import type { FileFilter } from "../types.js";
import { renameTargets } from "./delta.js";
import type { RepositoryReviewState } from "./ReviewController.js";

export const NO_FILE_FILTER: FileFilter = { include: "", exclude: "", enabled: false };

export function fileFilterActive(filter: FileFilter): boolean {
  return (
    filter.enabled &&
    (splitPatterns(filter.include).length > 0 || splitPatterns(filter.exclude).length > 0)
  );
}

export function describeFileFilter(filter: FileFilter): string | undefined {
  if (!fileFilterActive(filter)) {
    return undefined;
  }
  const lines = [
    splitPatterns(filter.include).length ? `Files to include: ${filter.include.trim()}` : "",
    splitPatterns(filter.exclude).length ? `Files to exclude: ${filter.exclude.trim()}` : "",
  ].filter(Boolean);
  return lines.join("\n");
}

function splitPatterns(text: string): string[] {
  const patterns: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "{" || char === "[") {
      depth += 1;
    } else if ((char === "}" || char === "]") && depth > 0) {
      depth -= 1;
    }
    if (char === "," && depth === 0) {
      patterns.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  patterns.push(current);
  return patterns.map((pattern) => pattern.trim()).filter(Boolean);
}

function globsFor(pattern: string): string[] {
  const normalized = pattern.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.startsWith("./")) {
    const rooted = normalized.slice(2);
    return rooted ? [rooted, `${rooted}/**`] : [];
  }
  const glob = normalized.startsWith(".") ? `*${normalized}` : normalized;
  return [`**/${glob}`, `**/${glob}/**`].map((expanded) => expanded.replace(/\*\*\/\*\*/g, "**"));
}

function compile(text: string): ((path: string) => boolean) | undefined {
  const globs = splitPatterns(text).flatMap(globsFor);
  return globs.length ? picomatch(globs, { dot: true }) : undefined;
}

let compiled: { key: string; matches: (path: string) => boolean } | undefined;

export function fileFilterMatcher(filter: FileFilter): (path: string) => boolean {
  const key = `${filter.enabled}\0${filter.include}\0${filter.exclude}`;
  if (compiled?.key !== key) {
    const include = filter.enabled ? compile(filter.include) : undefined;
    const exclude = filter.enabled ? compile(filter.exclude) : undefined;
    compiled = {
      key,
      matches: (path) => (include?.(path) ?? true) && !(exclude?.(path) ?? false),
    };
  }
  return compiled.matches;
}

const visibleRepositories = new WeakMap<
  RepositoryReviewState,
  { filter: FileFilter; repository: RepositoryReviewState }
>();

export function visibleRepository(
  repository: RepositoryReviewState,
  filter: FileFilter,
): RepositoryReviewState {
  if (!fileFilterActive(filter)) {
    return repository;
  }
  const cached = visibleRepositories.get(repository);
  if (cached?.filter.include === filter.include && cached.filter.exclude === filter.exclude) {
    return cached.repository;
  }
  const matches = fileFilterMatcher(filter);
  const { changes } = repository;
  const rowPath = renameTargets(changes);
  const keep = <F extends { path: string }>(files: F[]): F[] =>
    files.filter((file) => matches(rowPath(file.path)));
  const visible: RepositoryReviewState = {
    ...repository,
    files: repository.files?.filter(matches),
    changes: {
      ...changes,
      staged: keep(changes.staged),
      unstaged: keep(changes.unstaged),
      committed: keep(changes.committed),
      net: keep(changes.net),
    },
  };
  visibleRepositories.set(repository, { filter, repository: visible });
  return visible;
}
