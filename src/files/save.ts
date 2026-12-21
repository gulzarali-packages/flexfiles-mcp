import { createWriteStream } from "node:fs";
import { access, constants, mkdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { withTimeout } from "../util.js";
import {
  assertAllowedPath,
  isAllowedPath,
  outsideAllowedError,
  realPathForCreate,
  resolveRequestedPath,
  type AllowedDirectories,
} from "./access.js";
import { InputFileError } from "./local.js";

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const MAX_NAME_LENGTH = 200;

/** A file name safe to create in any folder: no path parts or control characters. */
export function safeFileName(name: string | undefined, fallback: string): string {
  // Split on both separators by hand: path.basename on Windows would read
  // "Report: Q3.pdf" as drive "Report:" and drop the first word.
  const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_").replace(/^\.+/, "").trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= MAX_NAME_LENGTH) return cleaned;
  const extension = path.extname(cleaned).slice(0, 16);
  return cleaned.slice(0, MAX_NAME_LENGTH - extension.length) + extension;
}

function candidateName(name: string, attempt: number): string {
  if (attempt === 0) return name;
  const extension = path.extname(name);
  return `${name.slice(0, name.length - extension.length)} (${attempt})${extension}`;
}

/**
 * Makes sure `value` is a folder inside an allowed folder that results can be
 * written to, creating it if needed. Called before anything is uploaded, so a
 * bad save_to costs no conversion.
 */
export async function prepareDirectory(value: string, cwd: string, allowed: AllowedDirectories): Promise<string> {
  // Network and device paths are refused before any lookup (see access.ts).
  const directory = resolveRequestedPath("save_to", value, cwd, allowed);
  // What counts is where the folder really is, or would be created: through a
  // symlinked parent that may be elsewhere, and a path may reach an allowed
  // folder through a symlink (on macOS /var and /tmp lead to /private).
  const real = await realPathForCreate(directory);
  if (!isAllowedPath(real, allowed)) {
    throw outsideAllowedError("save_to", isAllowedPath(directory, allowed) ? real : directory, allowed);
  }
  const existing = await stat(directory).catch(() => undefined);
  if (existing && !existing.isDirectory()) {
    throw new InputFileError(`save_to is a file, not a folder: ${directory}`);
  }
  try {
    await mkdir(directory, { recursive: true });
  } catch (error) {
    throw new InputFileError(`Can't create the folder ${directory}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}. Choose another save_to.`);
  }
  try {
    await access(directory, constants.W_OK);
  } catch {
    throw new InputFileError(`Can't write to the folder ${directory}. Choose another save_to.`);
  }
  assertAllowedPath("save_to", await realpath(directory), allowed);
  return directory;
}

/**
 * Downloads a signed result link into `directory` under `name`, adding
 * " (1)", " (2)"... instead of ever overwriting a file. Returns the path.
 */
export async function downloadToDirectory(
  url: string,
  directory: string,
  name: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/i.test(url)) {
    throw new Error("FlexFiles returned a result link that isn't https; it wasn't downloaded.");
  }
  const response = await fetchImpl(url, { signal: withTimeout(DOWNLOAD_TIMEOUT_MS, signal) });
  if (!response.ok || !response.body) {
    throw new Error(`Downloading the result failed (HTTP ${response.status}). The link may have expired; call get_conversion again.`);
  }
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const target = path.join(directory, candidateName(name, attempt));
    let stream;
    try {
      // "wx" fails if the file exists, so a file that appears meanwhile is
      // never overwritten either.
      stream = createWriteStream(target, { flags: "wx" });
      await new Promise<void>((resolve, reject) => {
        stream!.once("open", () => resolve());
        stream!.once("error", reject);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), stream);
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
    return target;
  }
  throw new Error(`Too many files named like ${name} in ${directory}.`);
}
