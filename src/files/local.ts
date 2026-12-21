import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { FileKind, ToolInfo } from "../api/types.js";
import {
  isAllowedPath,
  outsideAllowedError,
  realPathForCreate,
  resolveRequestedPath,
  type AllowedDirectories,
} from "./access.js";
import { detectFileKind, HEAD_BYTES, KIND_NOUNS } from "./kinds.js";

// No FlexFiles plan accepts a bigger file, so don't start an upload the API
// will refuse.
export const MAX_FILE_BYTES = 5 * 1024 ** 3;

export class InputFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputFileError";
  }
}

export type InputFile =
  | { type: "local"; input: string; path: string; name: string; size: number; kind: FileKind }
  | { type: "url"; input: string; url: string; name?: string };

export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(homedir(), value.slice(2));
  return value;
}

export function resolveLocalPath(value: string, cwd: string): string {
  const expanded = value.startsWith("file://") ? fileURLToPath(value) : expandHome(value);
  return path.resolve(cwd, expanded);
}

async function readHead(filePath: string): Promise<Uint8Array> {
  const handle = await open(filePath, "r");
  try {
    const buffer = new Uint8Array(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function acceptedNouns(accepts: FileKind[]): string {
  return accepts.map((kind) => KIND_NOUNS[kind]).join(" or ");
}

/**
 * Checks one file argument: an https link is passed to FlexFiles as is; a
 * local path must not be a network or device path, and must be inside an
 * allowed folder (before and after symlinks are resolved), a regular file, at
 * most 5 GB, and of a kind the tool reads.
 */
export async function inspectInput(
  value: string,
  accepts: FileKind[],
  cwd: string,
  allowed: AllowedDirectories,
  label = "File",
): Promise<InputFile> {
  const input = value.trim();
  if (!input) throw new InputFileError(`${label} is empty.`);
  if (/^https:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new InputFileError(`${label} is not a valid link: ${input}`);
    }
    return { type: "url", input, url: url.toString() };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !input.startsWith("file://")) {
    throw new InputFileError(`${label} must be a local path or an https:// link (got ${input.split("://")[0]}://).`);
  }

  // Network and device paths are refused before any lookup: on Windows even a
  // realpath of \\server\share makes the computer connect there.
  const requested = resolveRequestedPath(label, input, cwd, allowed);
  const resolved = await realpath(requested).catch(() => undefined);
  // What counts is where the path really leads (for a missing file, where its
  // folder does): a symlink inside an allowed folder may point anywhere, and a
  // path may reach an allowed folder through a symlink (on macOS /var and /tmp
  // lead to /private, where the working folder is). Paths outside all get the
  // same answer, whether or not they exist, so nothing outside can be probed.
  const real = resolved ?? (await realPathForCreate(requested));
  if (!isAllowedPath(real, allowed)) {
    throw outsideAllowedError(label, isAllowedPath(requested, allowed) ? real : requested, allowed);
  }
  if (!resolved) throw new InputFileError(`${label} not found: ${requested}`);
  const info = await stat(resolved);
  if (info.isDirectory()) {
    throw new InputFileError(`${label} is a folder, not a file: ${requested}. Name each file separately; folders aren't sent.`);
  }
  if (!info.isFile()) throw new InputFileError(`${label} isn't a regular file: ${requested}.`);
  if (info.size === 0) throw new InputFileError(`${label} is empty: ${requested}`);
  if (info.size > MAX_FILE_BYTES) {
    throw new InputFileError(`${label} is larger than 5 GB, the most any FlexFiles plan accepts: ${requested}`);
  }

  const name = path.basename(resolved);
  const kind = detectFileKind(await readHead(resolved), name);
  if (!kind) {
    throw new InputFileError(
      `${label} (${name}) isn't a PDF, image, Word or HTML file, so it wasn't sent. FlexFiles tools only read those kinds of files.`,
    );
  }
  if (!accepts.includes(kind)) {
    throw new InputFileError(`${label} (${name}) is ${KIND_NOUNS[kind]}, but this tool reads ${acceptedNouns(accepts)} files.`);
  }
  return { type: "local", input, path: resolved, name, size: info.size, kind };
}

export async function inspectInputs(
  values: string[],
  tool: ToolInfo,
  cwd: string,
  allowed: AllowedDirectories,
): Promise<InputFile[]> {
  if (values.length < tool.minFiles || values.length > tool.maxFiles) {
    const expected =
      tool.minFiles === tool.maxFiles ? `exactly ${tool.minFiles}` : `${tool.minFiles} to ${tool.maxFiles}`;
    throw new InputFileError(
      `${tool.action} takes ${expected} file(s), got ${values.length}.${tool.filesHelp ? ` ${tool.filesHelp}` : ""}`,
    );
  }
  const files: InputFile[] = [];
  for (const [index, value] of values.entries()) {
    files.push(await inspectInput(value, tool.accepts, cwd, allowed, values.length > 1 ? `File ${index + 1}` : "File"));
  }
  const kinds = new Set(files.map((file) => file.type));
  if (kinds.size > 1) {
    throw new InputFileError("Send either local files or links in one conversion, not a mix of both.");
  }
  return files;
}
