import type * as vscode from "vscode";
import { z } from "zod";

const GitUriQuery = z.object({
  path: z.string(),
  ref: z.string(),
  submoduleOf: z.string().optional(),
});

export function gitUriFilePath(uri: vscode.Uri): string | undefined {
  if (uri.scheme !== "git") {
    return undefined;
  }
  let query: unknown;
  try {
    query = JSON.parse(uri.query);
  } catch {
    return undefined;
  }
  const parsed = GitUriQuery.safeParse(query);
  if (!parsed.success || parsed.data.submoduleOf !== undefined) {
    return undefined;
  }
  return parsed.data.path;
}
