import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Every file system call the checks could make is watched, to show that a
// network or device path is refused before any of them (on Windows a lookup
// alone connects to the server and offers the user's login).
const fsCalls = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const watched = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: Parameters<T>) => {
      fsCalls.push(`${name} ${String(args[0])}`);
      return fn(...args);
    }) as T;
  return {
    ...actual,
    realpath: watched("realpath", actual.realpath),
    stat: watched("stat", actual.stat),
    open: watched("open", actual.open),
    mkdir: watched("mkdir", actual.mkdir),
    access: watched("access", actual.access),
  };
});

const { allowedDirectories, resolveRequestedPath } = await import("../src/files/access.js");
const { inspectInput } = await import("../src/files/local.js");
const { prepareDirectory } = await import("../src/files/save.js");
const { PDF_BYTES } = await import("./fakeApi.js");

type AllowedDirectories = Awaited<ReturnType<typeof allowedDirectories>>;

// Written as an assistant could be led to send them; the same on every platform.
const NETWORK_PATHS = [
  "\\\\attacker.example\\share\\x.pdf",
  "//attacker.example/share/x.pdf",
  "\\/attacker.example/share/x.pdf",
  "/\\attacker.example\\share\\x.pdf",
  "\\\\\\attacker.example\\share\\x.pdf",
  "\\\\192.0.2.10@SSL@443\\DavWWWRoot\\x.pdf",
  "file:////attacker.example/share/x.pdf",
  "file://localhost//attacker.example/share/x.pdf",
];
const DEVICE_PATHS = [
  "\\\\?\\UNC\\attacker.example\\share\\x.pdf",
  "\\\\?\\C:\\Users\\me\\Documents\\x.pdf",
  "//?/UNC/attacker.example/share/x.pdf",
  "\\\\.\\pipe\\x",
  "\\\\.\\C:\\x.pdf",
  "/\\.\\PhysicalDrive0",
  "file:///%5C%5C%3F%5CUNC%5Cattacker.example%5Cshare%5Cx.pdf",
];
const REMOTE_FILE_URLS = ["file://attacker.example/share/x.pdf", "file://192.0.2.10/c$/x.pdf", "FILE://attacker.example/s/x.pdf"];

describe("network and device paths", () => {
  let dir: string;
  let allowed: AllowedDirectories;

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "flexfiles-mcp-unc-")));
    await writeFile(path.join(dir, "report.pdf"), PDF_BYTES);
    allowed = await allowedDirectories("env", [dir]);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    fsCalls.length = 0;
  });

  it("refuses network paths as files and as save_to, before any file system call", async () => {
    for (const value of NETWORK_PATHS) {
      await expect(inspectInput(value, ["pdf"], dir, allowed), value).rejects.toThrow(
        /^File is a network path, on another computer: .*FlexFiles only opens network paths inside the folders in FLEXFILES_ALLOWED_DIRS/,
      );
      await expect(prepareDirectory(value, dir, allowed), value).rejects.toThrow(/^save_to is a network path/);
    }
    expect(fsCalls).toEqual([]);
  });

  it("refuses Windows device paths, before any file system call", async () => {
    for (const value of DEVICE_PATHS) {
      await expect(inspectInput(value, ["pdf"], dir, allowed), value).rejects.toThrow(/^File is a Windows device path/);
      await expect(prepareDirectory(value, dir, allowed), value).rejects.toThrow(/^save_to is a Windows device path/);
    }
    expect(fsCalls).toEqual([]);
  });

  it("refuses file:// links to another computer, before any file system call", async () => {
    for (const value of REMOTE_FILE_URLS.filter((url) => url.startsWith("file:"))) {
      await expect(inspectInput(value, ["pdf"], dir, allowed), value).rejects.toThrow(/^File is a file:\/\/ link to another computer/);
    }
    for (const value of REMOTE_FILE_URLS) {
      await expect(prepareDirectory(value, dir, allowed), value).rejects.toThrow(/^save_to is a file:\/\/ link to another computer/);
    }
    expect(fsCalls).toEqual([]);
    expect(await readdir(dir)).toEqual(["report.pdf"]);
  });

  it("still accepts local files, including file:// and file://localhost links", async () => {
    const file = path.join(dir, "report.pdf");
    const url = pathToFileURL(file).href;
    for (const value of [file, "report.pdf", url, url.replace(/^file:\/\/\//, "file://localhost/")]) {
      expect(await inspectInput(value, ["pdf"], dir, allowed), value).toMatchObject({ type: "local", path: file });
    }
  });

  it("accepts a network path only inside an allowed folder on that share", () => {
    const share: AllowedDirectories = { source: "env", dirs: ["\\\\nas\\team\\docs"], match: ["\\\\nas\\team\\docs"] };
    for (const value of ["\\\\nas\\team\\docs\\x.pdf", "//nas/team/docs/x.pdf", "\\\\NAS\\Team\\Docs\\sub\\x.pdf", "\\\\nas\\team\\docs"]) {
      expect(() => resolveRequestedPath("File", value, dir, share), value).not.toThrow();
    }
    for (const value of [
      "\\\\nas\\team\\other\\x.pdf",
      "\\\\nas\\team\\docs\\..\\secret\\x.pdf",
      "\\\\nas\\team\\docsx\\x.pdf",
      "\\\\attacker.example\\team\\docs\\x.pdf",
      "\\\\attacker.example\\share\\x.pdf",
    ]) {
      expect(() => resolveRequestedPath("File", value, dir, share), value).toThrow(/network path/);
    }
    // Device paths and remote file:// links never, even onto an allowed share.
    expect(() => resolveRequestedPath("File", "\\\\?\\UNC\\nas\\team\\docs\\x.pdf", dir, share)).toThrow(/device path/);
    expect(() => resolveRequestedPath("File", "file://nas/team/docs/x.pdf", dir, share)).toThrow(/another computer/);
  });

  it.runIf(process.platform === "win32")("refuses a relative path when the working folder is a network share", () => {
    expect(() => resolveRequestedPath("File", "x.pdf", "\\\\attacker.example\\share", allowed)).toThrow(/network path/);
  });
});
