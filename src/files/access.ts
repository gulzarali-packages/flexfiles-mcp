import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { InputFileError, resolveLocalPath } from "./local.js";

// Which local folders the server may read files from and save results to.
// A prompt-injected assistant can name any path, so files are only read and
// written inside:
//   1. the folders the app shares with the server (MCP roots), when it does,
//      plus FLEXFILES_ALLOWED_DIRS if set;
//   2. otherwise FLEXFILES_ALLOWED_DIRS, when set;
//   3. otherwise the working folder (unless it's the home folder or above it, where
//      desktop apps start servers), ~/Documents, ~/Downloads and ~/Desktop.

export const ALLOWED_DIRS_ENV = "FLEXFILES_ALLOWED_DIRS";

export const DEFAULT_HOME_FOLDERS = ["Documents", "Downloads", "Desktop"] as const;

export type AllowedDirsSource = "roots" | "env" | "default";

export interface AllowedDirectories {
  source: AllowedDirsSource;
  /** The folders, absolute, as configured (for messages). */
  dirs: string[];
  /** The folders plus their symlink-free paths, for matching. */
  match: string[];
}

export type AllowedDirsProvider = () => Promise<AllowedDirectories>;

/** The folders FLEXFILES_ALLOWED_DIRS names (separated like PATH), or undefined when it names none. */
export function parseAllowedDirs(value: string | undefined, cwd: string): string[] | undefined {
  const dirs = (value ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolveLocalPath(entry, cwd));
  return dirs.length ? dirs : undefined;
}

/**
 * The working folder and the usual document folders. The working folder is
 * left out when it is the home folder or above it (a filesystem root, say):
 * desktop apps start servers there (Claude Desktop on Linux uses the home
 * folder), and allowing it would let in ~/.ssh, ~/.aws and every other file.
 */
export function defaultAllowedDirs(cwd: string, home: string = homedir()): string[] {
  const resolved = path.resolve(cwd);
  const homeDir = path.resolve(home);
  const fromCwd = path.relative(resolved, homeDir);
  const coversHome = fromCwd === "" || (!fromCwd.startsWith("..") && !path.isAbsolute(fromCwd));
  const dirs = resolved === path.parse(resolved).root || coversHome ? [] : [resolved];
  return [...dirs, ...DEFAULT_HOME_FOLDERS.map((name) => path.join(home, name))];
}

/** The local folders among the app's roots (file:// URIs only). */
export function rootsToDirs(roots: { uri: string }[]): string[] {
  const dirs: string[] = [];
  for (const root of roots) {
    if (!/^file:\/\//i.test(root.uri)) continue;
    try {
      dirs.push(path.resolve(fileURLToPath(root.uri)));
    } catch {
      // Not a usable local path on this system.
    }
  }
  return dirs;
}

export async function allowedDirectories(source: AllowedDirsSource, dirs: string[]): Promise<AllowedDirectories> {
  const unique = [...new Set(dirs.map((dir) => path.resolve(dir)))];
  const match = new Set(unique);
  for (const dir of unique) {
    const real = await realpath(dir).catch(() => undefined);
    if (real) match.add(real);
  }
  return { source, dirs: unique, match: [...match] };
}

/** FLEXFILES_ALLOWED_DIRS, or the default folders: what applies when the app shares no roots. */
export function configuredAllowedDirs(env: NodeJS.ProcessEnv, cwd: string): Promise<AllowedDirectories> {
  const configured = parseAllowedDirs(env[ALLOWED_DIRS_ENV], cwd);
  return configured ? allowedDirectories("env", configured) : allowedDirectories("default", defaultAllowedDirs(cwd));
}

// Windows and (by default) macOS file systems ignore case.
const comparable = (value: string): string =>
  process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;

export function isInsideDir(target: string, dir: string): boolean {
  const relative = path.relative(comparable(dir), comparable(target));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function isAllowedPath(target: string, allowed: AllowedDirectories): boolean {
  return allowed.match.some((dir) => isInsideDir(target, dir));
}

function describeAllowed(allowed: AllowedDirectories): string {
  const where = allowed.dirs.join(", ");
  switch (allowed.source) {
    case "roots":
      return `the folders your app shares with this server (${where}). To use others, add them to ${ALLOWED_DIRS_ENV} in the server's settings`;
    case "env":
      return `the folders in ${ALLOWED_DIRS_ENV} (${where})`;
    default:
      // The working folder is left out when it's the home folder or above it.
      return `${allowed.dirs.length > DEFAULT_HOME_FOLDERS.length ? "the working folder, " : ""}Documents, Downloads and Desktop (${where}). To use others, set ${ALLOWED_DIRS_ENV} in the server's settings`;
  }
}

export function outsideAllowedError(label: string, target: string, allowed: AllowedDirectories): InputFileError {
  return new InputFileError(`${label} is outside the folders FlexFiles may use: ${target}. Allowed: ${describeAllowed(allowed)}.`);
}

/** Throws unless `target` is inside an allowed folder. */
export function assertAllowedPath(label: string, target: string, allowed: AllowedDirectories): void {
  if (!isAllowedPath(target, allowed)) throw outsideAllowedError(label, target, allowed);
}

/**
 * The symlink-free form of a path that may not exist yet: its nearest
 * existing ancestor resolved, plus the rest. A folder about to be created
 * through a symlinked parent shows where it would really land.
 */
export async function realPathForCreate(target: string): Promise<string> {
  let existing = target;
  for (;;) {
    try {
      const real = await realpath(existing);
      return path.join(real, path.relative(existing, target));
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return target;
      existing = parent;
    }
  }
}
