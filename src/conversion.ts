import { openAsBlob } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { FlexFilesClient } from "./api/client.js";
import { TERMINAL_STATUSES, type Conversion, type ConversionResult, type ToolInfo, type ToolSetting } from "./api/types.js";
import type { Catalog } from "./catalog.js";
import {
  assertAllowedPath,
  configuredAllowedDirs,
  isAllowedPath,
  type AllowedDirectories,
  type AllowedDirsProvider,
} from "./files/access.js";
import { InputFileError, inspectInput, inspectInputs, type InputFile } from "./files/local.js";
import { downloadToDirectory, prepareDirectory, safeFileName } from "./files/save.js";
import { sleep } from "./util.js";

export const DEFAULT_WAIT_SECONDS = 50;
export const MAX_WAIT_SECONDS = 600;
export interface PollTiming {
  fastMs: number;
  slowMs: number;
  fastWindowMs: number;
}

// Check often at first (most conversions take seconds), then back off.
export const DEFAULT_POLL_TIMING: PollTiming = { fastMs: 2_000, slowMs: 5_000, fastWindowMs: 20_000 };

export interface ConversionOutcome {
  conversionId: string;
  action?: string;
  status: string;
  done: boolean;
  inputFiles: string[];
  outputCount?: number | null;
  resultUrl?: string;
  resultFileName?: string;
  zipUrl?: string;
  zipFileName?: string;
  expiresInSeconds?: number;
  savedFiles?: string[];
  /** True when savedFiles were saved by an earlier call, not this one. */
  alreadySaved?: boolean;
  resultNotice?: Record<string, unknown>;
  error?: string;
  queuePosition?: number | null;
  estimatedSeconds?: number | null;
  /** Total size of the local input files (absent when an input was a link). */
  inputBytes?: number;
  /** Size of the saved result. */
  outputBytes?: number;
  next?: string;
}

export type ProgressReporter = (elapsedSeconds: number, totalSeconds: number, message: string) => Promise<void> | void;

export interface RunOptions {
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
}

/** Turns the assistant's `options` object into the API's string form fields, checking each against the tool. */
export function settingsToFormFields(tool: ToolInfo, options: Record<string, unknown> | undefined): Record<string, string> {
  const fields: Record<string, string> = {};
  const settings = new Map(tool.settings.map((setting) => [setting.key, setting]));
  for (const [key, raw] of Object.entries(options ?? {})) {
    if (raw === undefined || raw === null || raw === "") continue;
    const setting = settings.get(key);
    if (!setting) {
      const known = tool.settings.map((item) => item.key);
      throw new InputFileError(
        `${tool.action} has no setting "${key}". ${known.length ? `Its settings are: ${known.join(", ")}.` : "It takes no settings."}`,
      );
    }
    fields[key] = settingValue(tool, setting, raw);
  }
  const missing = tool.settings.filter((setting) => setting.required && !fields[setting.key]).map((setting) => setting.key);
  if (missing.length) {
    throw new InputFileError(`${tool.action} needs: ${missing.join(", ")}. Call list_tools with action "${tool.action}" for details.`);
  }
  return fields;
}

function settingValue(tool: ToolInfo, setting: ToolSetting, raw: unknown): string {
  const value = typeof raw === "object" ? JSON.stringify(raw) : String(raw).trim();
  if (setting.type === "integer" && !/^-?\d+$/.test(value)) {
    throw new InputFileError(`${tool.action}: ${setting.key} must be a whole number (got ${value}).`);
  }
  if (setting.type === "boolean") {
    const normalized = value.toLowerCase();
    if (!["true", "false"].includes(normalized)) {
      throw new InputFileError(`${tool.action}: ${setting.key} must be true or false (got ${value}).`);
    }
    return normalized;
  }
  if (setting.type === "json") {
    try {
      JSON.parse(value);
    } catch {
      throw new InputFileError(`${tool.action}: ${setting.key} must be JSON. ${setting.help ?? ""}`.trim());
    }
  }
  if (setting.choices?.length && !setting.choices.some((choice) => choice.value === value)) {
    const allowed = setting.choices.map((choice) => choice.value).join(", ");
    throw new InputFileError(`${tool.action}: ${setting.key} must be one of ${allowed} (got ${value}).`);
  }
  return value;
}

async function appendFile(form: FormData, field: string, file: InputFile): Promise<void> {
  if (file.type === "local") {
    form.append(field, await openAsBlob(file.path), file.name);
  } else {
    form.append(field, file.url);
  }
}

function outcomeFrom(conversion: Conversion, inputFiles: string[]): ConversionOutcome {
  const status = String(conversion.status ?? "queued");
  const outcome: ConversionOutcome = {
    conversionId: conversion.conversionId,
    action: conversion.action,
    status,
    done: TERMINAL_STATUSES.has(status),
    inputFiles: conversion.files?.length ? conversion.files.map((file) => file.name ?? "").filter(Boolean) : inputFiles,
  };
  for (const key of ["outputCount", "resultNotice", "error", "queuePosition", "estimatedSeconds"] as const) {
    if (conversion[key] !== undefined) (outcome as unknown as Record<string, unknown>)[key] = conversion[key];
  }
  return outcome;
}

export class ConversionRunner {
  // Where each conversion started here should be saved, and what was
  // already saved, so asking about the same conversion twice doesn't make
  // a second copy.
  private readonly saveDirs = new Map<string, string>();
  // Per conversion and folder: asking again doesn't save a second copy, but
  // asking with another save_to does save one there.
  private readonly savedFiles = new Map<string, string[]>();
  // Per conversion: the local inputs' total size, to report how the size changed.
  private readonly inputBytes = new Map<string, number>();

  constructor(
    private readonly client: FlexFilesClient,
    private readonly catalog: Catalog,
    private readonly cwd: string = process.cwd(),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timing: PollTiming = DEFAULT_POLL_TIMING,
    // Where local files may be read and results saved (files/access.ts).
    private readonly allowedDirs: AllowedDirsProvider = () => configuredAllowedDirs(process.env, cwd),
  ) {}

  /** Where results go when the assistant names no folder. */
  defaultSaveDir(files: InputFile[], allowed: AllowedDirectories): string {
    const local = files.find((file) => file.type === "local");
    if (local?.type === "local") return path.dirname(local.path);
    // Desktop apps often start servers with / as the working directory.
    const fallback = this.cwd === path.parse(this.cwd).root ? path.join(homedir(), "Downloads") : this.cwd;
    // Results of links stay inside the allowed folders too.
    return isAllowedPath(fallback, allowed) ? fallback : allowed.dirs[0] ?? fallback;
  }

  async convert(
    args: {
      action: string;
      files: string[];
      options?: Record<string, unknown>;
      backgroundImage?: string;
      waitSeconds?: number;
      saveTo?: string;
      download?: boolean;
    },
    run: RunOptions = {},
  ): Promise<ConversionOutcome> {
    const tool = this.catalog.get(args.action);
    if (!tool) {
      throw new InputFileError(`Unknown action "${args.action}". Call list_tools to see the available actions.`);
    }
    const fields = settingsToFormFields(tool, args.options);
    const allowed = await this.allowedDirs();
    const files = await inspectInputs(args.files, tool, this.cwd, allowed);

    let background: InputFile | undefined;
    if (args.backgroundImage) {
      if (!tool.extraFiles?.some((extra) => extra.key === "backgroundImage")) {
        throw new InputFileError(`${tool.action} doesn't take a background image.`);
      }
      background = await inspectInput(args.backgroundImage, ["image"], this.cwd, allowed, "Background image");
      if (background.type !== "local") {
        throw new InputFileError("background_image must be a local image file, not a link.");
      }
      fields.backgroundType ??= "image";
    }

    const form = new FormData();
    form.append("action", tool.action);
    for (const file of files) await appendFile(form, file.type === "local" ? "files[]" : "fileUrls[]", file);
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    if (background) await appendFile(form, "backgroundImage", background);

    // Only checked (and created) when the result will be saved here.
    const download = args.download ?? true;
    const saveDir =
      args.saveTo && download ? await prepareDirectory(args.saveTo, this.cwd, allowed) : this.defaultSaveDir(files, allowed);
    const inputNames = files.map((file) => (file.type === "local" ? file.name : file.url));

    const created = await this.client.createConversion(form, run.signal);
    this.saveDirs.set(created.conversionId, saveDir);
    if (files.every((file) => file.type === "local")) {
      this.inputBytes.set(created.conversionId, files.reduce((sum, file) => sum + (file.type === "local" ? file.size : 0), 0));
    }
    const waitSeconds = Math.min(Math.max(args.waitSeconds ?? DEFAULT_WAIT_SECONDS, 0), MAX_WAIT_SECONDS);
    const latest = await this.waitFor({ ...created, action: created.action ?? tool.action }, waitSeconds, run);
    return this.finish(latest, inputNames, { download, saveDir }, run);
  }

  async status(
    args: { conversionId: string; saveTo?: string; download?: boolean; waitSeconds?: number },
    run: RunOptions = {},
  ): Promise<ConversionOutcome> {
    const conversion = await this.client.getConversion(args.conversionId, run.signal);
    const latest = await this.waitFor(conversion, Math.min(Math.max(args.waitSeconds ?? 0, 0), MAX_WAIT_SECONDS), run);
    const download = args.download ?? true;
    const allowed = await this.allowedDirs();
    const saveDir = args.saveTo && download
      ? await prepareDirectory(args.saveTo, this.cwd, allowed)
      : this.saveDirs.get(args.conversionId) ?? this.defaultSaveDir([], allowed);
    return this.finish(latest, [], { download, saveDir }, run);
  }

  private async waitFor(conversion: Conversion, waitSeconds: number, run: RunOptions): Promise<Conversion> {
    let latest = conversion;
    const started = Date.now();
    const deadline = started + waitSeconds * 1000;
    while (!TERMINAL_STATUSES.has(String(latest.status)) && Date.now() < deadline) {
      const elapsed = Date.now() - started;
      await run.onProgress?.(Math.round(elapsed / 1000), waitSeconds, `FlexFiles is working on it (${latest.status}).`);
      const pause = elapsed < this.timing.fastWindowMs ? this.timing.fastMs : this.timing.slowMs;
      // The last check lands on the deadline itself.
      await sleep(Math.min(pause, Math.max(deadline - Date.now(), 0)), run.signal);
      latest = { ...latest, ...(await this.client.getConversion(conversion.conversionId, run.signal)) };
    }
    return latest;
  }

  private async finish(
    conversion: Conversion,
    inputNames: string[],
    options: { download: boolean; saveDir: string },
    run: RunOptions,
  ): Promise<ConversionOutcome> {
    const outcome = outcomeFrom(conversion, inputNames);
    if (outcome.status === "failed") {
      outcome.next = "The conversion failed; see error. Fix the input or settings and call convert_file again.";
      return outcome;
    }
    if (outcome.status !== "completed") {
      outcome.next = `Call get_conversion with conversion_id "${outcome.conversionId}" in a little while.`;
      return outcome;
    }
    const result = await this.client.getResult(outcome.conversionId, run.signal);
    Object.assign(outcome, linksFrom(result));
    if (options.download) {
      try {
        const saved = await this.save(outcome, result, options.saveDir, run.signal);
        outcome.savedFiles = saved.files;
        if (saved.files.length) dropLinks(outcome);
        if (saved.earlier) outcome.alreadySaved = true;
        await this.addSizes(outcome);
      } catch (error) {
        if (run.signal?.aborted) throw error;
        // The conversion is done (and counted): hand back the links and the
        // id instead of losing the result to a local disk problem.
        const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
        outcome.next =
          `The result is ready but couldn't be saved in ${options.saveDir} (${reason}). ` +
          `Use the download link, or call get_conversion with conversion_id "${outcome.conversionId}" and another save_to.`;
      }
    }
    return outcome;
  }

  /** Input and result sizes, when there's one saved result and the inputs were local files. */
  private async addSizes(outcome: ConversionOutcome): Promise<void> {
    const inputBytes = this.inputBytes.get(outcome.conversionId);
    const [saved, ...others] = outcome.savedFiles ?? [];
    if (inputBytes === undefined || !saved || others.length) return;
    try {
      outcome.outputBytes = (await stat(saved)).size;
      outcome.inputBytes = inputBytes;
    } catch {
      // Size is a nicety; a file that can't be read now is reported without it.
    }
  }

  private async save(
    outcome: ConversionOutcome,
    result: ConversionResult,
    saveDir: string,
    signal?: AbortSignal,
  ): Promise<{ files: string[]; earlier: boolean }> {
    // The allowed folders may have changed (the app's roots) since the
    // conversion started.
    assertAllowedPath("The result folder", saveDir, await this.allowedDirs());
    const conversionId = outcome.conversionId;
    const cacheKey = `${conversionId}\u0000${saveDir}`;
    const already = this.savedFiles.get(cacheKey);
    if (already) {
      const stillThere = await Promise.all(already.map((file) => access(file).then(() => true, () => false)));
      if (stillThere.every(Boolean)) return { files: already, earlier: true };
    }
    // Several outputs come as one ZIP; a single output as the file itself.
    const useZip = (result.outputCount ?? 1) > 1 || !result.resultUrl;
    const url = useZip ? result.zipUrl : result.resultUrl;
    if (!url) return { files: [], earlier: false };
    const fallback = useZip ? `flexfiles-${conversionId}.zip` : `flexfiles-${conversionId}`;
    const name = this.resultName(safeFileName(useZip ? result.zipFileName : result.resultFileName, fallback), outcome);
    const saved = [await downloadToDirectory(url, saveDir, name, signal, this.fetchImpl)];
    this.savedFiles.set(cacheKey, saved);
    return { files: saved, earlier: false };
  }

  /**
   * FlexFiles often names the output after the input ("report.pdf"), which
   * saved next to the original would become "report (1).pdf". Naming it
   * after the tool instead ("report - Compress PDF.pdf") says what it is.
   */
  private resultName(name: string, outcome: ConversionOutcome): string {
    const inputs = new Set(outcome.inputFiles.map((input) => sameNameKey(path.basename(input))));
    if (!inputs.has(sameNameKey(name))) return name;
    const label = (outcome.action && this.catalog.get(outcome.action)?.label) || outcome.action || "converted";
    const extension = path.extname(name);
    return safeFileName(`${name.slice(0, name.length - extension.length)} - ${label}${extension}`, name);
  }
}

// Extensions that are the same kind of file: "photo.jpeg" next to "photo.jpg"
// reads as the original, so it gets the tool's name too.
const SAME_EXTENSION: Record<string, string> = { ".jpeg": ".jpg", ".tif": ".tiff", ".htm": ".html" };

function sameNameKey(name: string): string {
  const lower = name.toLowerCase();
  const extension = path.extname(lower);
  return lower.slice(0, lower.length - extension.length) + (SAME_EXTENSION[extension] ?? extension);
}

const LINK_FIELDS = ["resultUrl", "resultFileName", "zipUrl", "zipFileName", "expiresInSeconds"] as const;

/**
 * Once the result is saved locally the answer names the saved files only:
 * the signed links would hand the model, and anything steering it, a working
 * download link to the user's document.
 */
function dropLinks(outcome: ConversionOutcome): void {
  for (const key of LINK_FIELDS) delete outcome[key];
}

function linksFrom(result: ConversionResult): Partial<ConversionOutcome> {
  const links: Partial<ConversionOutcome> = {};
  // Several outputs (split, PDF to JPG) are the ZIP: the API's resultUrl is
  // only the first of them, and offered beside the ZIP it reads as the result.
  const several = (result.outputCount ?? 1) > 1 && Boolean(result.zipUrl);
  for (const key of ["outputCount", "resultUrl", "resultFileName", "zipUrl", "zipFileName", "expiresInSeconds", "resultNotice"] as const) {
    if (several && (key === "resultUrl" || key === "resultFileName")) continue;
    if (result[key] !== undefined) (links as Record<string, unknown>)[key] = result[key];
  }
  return links;
}
