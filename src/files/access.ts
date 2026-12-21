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

// Network and device paths. On Windows a path starting with two slashes
// (\\server\share, //server/share, \\?\UNC\server\share, any mix of / and \)
// is on another computer: merely looking it up (realpath, stat) makes Windows
// connect to that server and offer the user's login (an NTLM hash). \\?\ and
// \\.\ name raw devices and skip Windows' path checks. A document can lead the
// assistant to name such a path, so these are refused before anything touches
// the file system, on every platform alike.
const NETWORK_PATH = /^[\\/]{2}/;
const DEVICE_PATH = /^[\\/]{2,}[?.](?:[\\/]|$)/;

/** The path a file:// link names as written (before any lookup), and its host. */
function fileUrlParts(value: string): { host: string; pathname: string } | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  let pathname = url.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Judged as written.
  }
  // URLs make "localhost" an empty host.
  return { host: url.hostname, pathname };
}

/**
 * True when `target`, read as a Windows path without any lookup, is inside an
 * allowed folder that is itself a network share (one the user configured).
 * Comparison ignores case, as Windows does.
 */
function insideAllowedShare(target: string, allowed: AllowedDirectories): boolean {
  const resolved = path.win32.resolve(target).toLowerCase();
  return allowed.match.some((dir) => {
    if (!NETWORK_PATH.test(dir) || DEVICE_PATH.test(dir)) return false;
    const relative = path.win32.relative(path.win32.resolve(dir).toLowerCase(), resolved);
    return relative === "" || (relative !== ".." && !relative.startsWith("..\\") && !path.win32.isAbsolute(relative));
  });
}

/**
 * Resolves a file argument or save_to folder to an absolute path without
 * touching the file system, refusing network and device paths first: Windows
 * device paths (\\?\, \\.\) always; file:// links naming another computer
 * always; other network paths (\\server\share, //server/share) unless they are
 * inside an allowed folder on that same share. Where local paths really lead
 * (symlinks) is still checked afterwards, by the caller.
 */
export function resolveRequestedPath(label: string, value: string, cwd: string, allowed: AllowedDirectories): string {
  let written = value;
  if (/^file:\/\//i.test(value)) {
    const parts = fileUrlParts(value);
    if (parts?.host) {
      throw new InputFileError(
        `${label} is a file:// link to another computer (${parts.host}): ${value}. FlexFiles only opens files on this computer.`,
      );
    }
    written = parts?.pathname ?? value;
  }
  const refuse = (candidate: string): void => {
    if (DEVICE_PATH.test(candidate)) {
      throw new InputFileError(`${label} is a Windows device path (\\\\?\\ or \\\\.\\), which FlexFiles never opens: ${value}.`);
    }
    if (NETWORK_PATH.test(candidate) && !insideAllowedShare(candidate, allowed)) {
      throw new InputFileError(
        `${label} is a network path, on another computer: ${value}. FlexFiles only opens network paths inside ${describeAllowed(allowed)}.`,
      );
    }
  };
  refuse(written);
  const requested = resolveLocalPath(value, cwd);
  // On Windows a relative path resolves onto a network share when the working
  // folder is one, and that resolved form is what gets looked up.
  if (process.platform === "win32") refuse(requested);
  return requested;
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
