import { mkdtemp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  allowedDirectories,
  defaultAllowedDirs,
  isInsideDir,
  parseAllowedDirs,
  rootsToDirs,
  type AllowedDirectories,
} from "../src/files/access.js";
import { detectFileKind } from "../src/files/kinds.js";
import { inspectInput, inspectInputs, InputFileError } from "../src/files/local.js";
import { downloadToDirectory, prepareDirectory, safeFileName } from "../src/files/save.js";
import { FALLBACK_TOOLS } from "../src/catalogFallback.js";
import { PDF_BYTES, PNG_BYTES } from "./fakeApi.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const tool = (action: string) => FALLBACK_TOOLS.find((item) => item.action === action)!;

describe("detectFileKind", () => {
  it("recognises PDFs and images by their bytes, whatever the name", () => {
    expect(detectFileKind(PDF_BYTES, "notes.txt")).toBe("pdf");
    expect(detectFileKind(new Uint8Array([...bytes("junk\n"), ...PDF_BYTES]), "x")).toBe("pdf");
    expect(detectFileKind(PNG_BYTES, "photo")).toBe("image");
    expect(detectFileKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "a.jpg")).toBe("image");
  });

  it("trusts a ZIP or OLE file as Word only with a Word name", () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    expect(detectFileKind(zip, "letter.docx")).toBe("word");
    expect(detectFileKind(zip, "backup.zip")).toBeNull();
    expect(detectFileKind(zip, "sheet.xlsx")).toBeNull();
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(detectFileKind(ole, "old.doc")).toBe("word");
    expect(detectFileKind(ole, "old.msg")).toBeNull();
  });

  it("accepts HTML by content or .html name, but never other text", () => {
    expect(detectFileKind(bytes("﻿  <!DOCTYPE html><html>"), "page")).toBe("html");
    expect(detectFileKind(bytes("<div>hi</div>"), "page.html")).toBe("html");
    expect(detectFileKind(bytes("API_KEY=secret\n"), ".env")).toBeNull();
    expect(detectFileKind(bytes("-----BEGIN OPENSSH PRIVATE KEY-----"), "id_ed25519")).toBeNull();
    expect(detectFileKind(new Uint8Array([0, 1, 2, 3]), "blob.html")).toBeNull();
  });
});

describe("inspectInput", () => {
  let dir: string;
  let allowed: AllowedDirectories;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "flexfiles-mcp-files-"));
    allowed = await allowedDirectories("env", [dir]);
    await writeFile(path.join(dir, "report.pdf"), PDF_BYTES);
    await writeFile(path.join(dir, "photo.png"), PNG_BYTES);
    await writeFile(path.join(dir, ".env"), "FLEXFILES_API_KEY=ff_secret\n");
    await writeFile(path.join(dir, "empty.pdf"), "");
    await mkdir(path.join(dir, "folder"));
    // Windows needs extra rights for symlinks; there the test uses a copy.
    if (process.platform === "win32") await writeFile(path.join(dir, "link.pdf"), PDF_BYTES);
    else await symlink(path.join(dir, "report.pdf"), path.join(dir, "link.pdf"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts a matching local file, resolving relative paths and symlinks", async () => {
    const file = await inspectInput("link.pdf", ["pdf"], dir, allowed);
    const expected = process.platform === "win32" ? "link.pdf" : "report.pdf";
    expect(file).toMatchObject({ type: "local", name: expected, kind: "pdf", path: await realpath(path.join(dir, expected)) });
  });

  it("passes https links through and refuses other schemes", async () => {
    expect(await inspectInput("https://example.com/a.pdf", ["pdf"], dir, allowed)).toEqual({
      type: "url",
      input: "https://example.com/a.pdf",
      url: "https://example.com/a.pdf",
    });
    await expect(inspectInput("http://example.com/a.pdf", ["pdf"], dir, allowed)).rejects.toThrow(/https:\/\//);
    await expect(inspectInput("ftp://example.com/a.pdf", ["pdf"], dir, allowed)).rejects.toThrow(/https:\/\//);
  });

  it("refuses files that aren't documents, before reading more than their first bytes", async () => {
    await expect(inspectInput(".env", ["pdf"], dir, allowed)).rejects.toThrow(/isn't a PDF, image, Word or HTML file/);
  });

  it("refuses the wrong kind for the tool, folders, empty and missing files", async () => {
    await expect(inspectInput("photo.png", ["pdf"], dir, allowed)).rejects.toThrow(/is image, but this tool reads PDF files/);
    await expect(inspectInput("folder", ["pdf"], dir, allowed)).rejects.toThrow(/is a folder, not a file/);
    await expect(inspectInput("empty.pdf", ["pdf"], dir, allowed)).rejects.toThrow(/empty/);
    await expect(inspectInput("nope.pdf", ["pdf"], dir, allowed)).rejects.toThrow(/not found/);
  });

  it("checks file counts and refuses a mix of files and links", async () => {
    await expect(inspectInputs(["report.pdf"], tool("merge-pdf"), dir, allowed)).rejects.toThrow(/2 to 3 file\(s\), got 1/);
    await expect(
      inspectInputs(["report.pdf", "https://example.com/b.pdf"], tool("merge-pdf"), dir, allowed),
    ).rejects.toThrow(InputFileError);
    const files = await inspectInputs(["report.pdf", "link.pdf"], tool("merge-pdf"), dir, allowed);
    expect(files.map((file) => file.type)).toEqual(["local", "local"]);
  });
});

describe("allowed folders", () => {
  let base: string;
  let inside: string;
  let outside: string;
  let allowed: AllowedDirectories;
  const symlinks = process.platform !== "win32";

  beforeAll(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "flexfiles-mcp-access-")));
    inside = path.join(base, "inside");
    outside = path.join(base, "outside");
    await mkdir(inside);
    await mkdir(outside);
    await writeFile(path.join(inside, "report.pdf"), PDF_BYTES);
    await writeFile(path.join(outside, "secret.pdf"), PDF_BYTES);
    if (symlinks) {
      await symlink(path.join(outside, "secret.pdf"), path.join(inside, "link.pdf"));
      await symlink(outside, path.join(inside, "door"));
    }
    allowed = await allowedDirectories("env", [inside]);
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("reads files only inside the allowed folders, naming them in the refusal", async () => {
    expect(await inspectInput("report.pdf", ["pdf"], inside, allowed)).toMatchObject({ type: "local", name: "report.pdf" });
    await expect(inspectInput(path.join(outside, "secret.pdf"), ["pdf"], inside, allowed)).rejects.toThrow(
      new RegExp(`File is outside the folders FlexFiles may use: .*secret\\.pdf\\. Allowed: the folders in FLEXFILES_ALLOWED_DIRS \\(${inside.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\)`),
    );
    await expect(inspectInput("../outside/secret.pdf", ["pdf"], inside, allowed)).rejects.toThrow(/outside the folders/);
    // A path outside isn't even looked at: missing and present files get the same answer.
    await expect(inspectInput(path.join(outside, "nope.pdf"), ["pdf"], inside, allowed)).rejects.toThrow(/outside the folders/);
    await expect(inspectInputs([path.join(outside, "secret.pdf"), "report.pdf"], tool("merge-pdf"), inside, allowed)).rejects.toThrow(
      /File 1 is outside/,
    );
  });

  it.skipIf(!symlinks)("refuses a symlink that leads outside", async () => {
    await expect(inspectInput("link.pdf", ["pdf"], inside, allowed)).rejects.toThrow(/outside the folders/);
    await expect(inspectInput("door/secret.pdf", ["pdf"], inside, allowed)).rejects.toThrow(/outside the folders/);
  });

  it.skipIf(!symlinks)("accepts a path that reaches an allowed folder through a symlink", async () => {
    // As on macOS, where /var/folders/… (tmpdir) is really /private/var/folders/…
    // and the working folder is reported in that real form.
    const alias = path.join(base, "alias");
    await symlink(inside, alias);
    try {
      expect(await inspectInput(path.join(alias, "report.pdf"), ["pdf"], base, allowed)).toMatchObject({
        type: "local",
        path: path.join(inside, "report.pdf"),
      });
      expect(await prepareDirectory(path.join(alias, "via-alias"), base, allowed)).toBe(path.join(alias, "via-alias"));
      expect(await readdir(inside)).toContain("via-alias");
      // A missing file named through the alias is reported missing, not outside.
      await expect(inspectInput(path.join(alias, "nope.pdf"), ["pdf"], base, allowed)).rejects.toThrow(/File not found/);
    } finally {
      await rm(alias);
      await rm(path.join(inside, "via-alias"), { recursive: true, force: true });
    }
  });

  it("saves only inside the allowed folders, and creates nothing outside", async () => {
    expect(await prepareDirectory("results", inside, allowed)).toBe(path.join(inside, "results"));
    await expect(prepareDirectory(path.join(outside, "results"), inside, allowed)).rejects.toThrow(/save_to is outside/);
    if (symlinks) {
      await expect(prepareDirectory("door/new", inside, allowed)).rejects.toThrow(/save_to is outside/);
    }
    expect(await readdir(outside)).toEqual(["secret.pdf"]);
  });

  it("matches whole folder names only", () => {
    expect(isInsideDir("/a/b/c.pdf", "/a/b")).toBe(true);
    expect(isInsideDir("/a/b", "/a/b")).toBe(true);
    expect(isInsideDir("/a/bc/c.pdf", "/a/b")).toBe(false);
    expect(isInsideDir("/a/..b/c.pdf", "/a")).toBe(true);
    expect(isInsideDir("/a", "/a/b")).toBe(false);
    expect(isInsideDir("/anything", "/")).toBe(true);
  });

  it("reads FLEXFILES_ALLOWED_DIRS, the defaults and the app's roots", () => {
    expect(parseAllowedDirs(undefined, "/work")).toBeUndefined();
    expect(parseAllowedDirs(` ${path.delimiter} `, "/work")).toBeUndefined();
    expect(parseAllowedDirs(["/srv/docs", "sub", "~/Projects"].join(path.delimiter), "/work")).toEqual([
      path.resolve("/srv/docs"),
      path.resolve("/work/sub"),
      path.join(homedir(), "Projects"),
    ]);
    expect(defaultAllowedDirs("/work/project", "/home/me")).toEqual([
      path.resolve("/work/project"),
      path.join("/home/me", "Documents"),
      path.join("/home/me", "Downloads"),
      path.join("/home/me", "Desktop"),
    ]);
    // Desktop apps start servers in /: that's not a folder to allow.
    expect(defaultAllowedDirs(path.parse(process.cwd()).root, "/home/me")).toHaveLength(3);
    // Claude Desktop on Linux starts servers in the home folder: allowing it
    // would let in ~/.ssh and everything else, so only the usual folders count.
    expect(defaultAllowedDirs("/home/me", "/home/me")).toHaveLength(3);
    expect(defaultAllowedDirs("/home", "/home/me")).toHaveLength(3);
    expect(defaultAllowedDirs("/home/me/Projects/app", "/home/me")[0]).toBe(path.resolve("/home/me/Projects/app"));
    const root = pathToFileURL(path.resolve("/work/project")).href;
    expect(rootsToDirs([{ uri: root }, { uri: "https://example.com/" }])).toEqual([path.resolve("/work/project")]);
  });
});

describe("saving results", () => {
  let server: Server;
  let base: string;
  let dir: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/missing") {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("result-bytes");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = await mkdtemp(path.join(tmpdir(), "flexfiles-mcp-save-"));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  it("cleans file names", () => {
    expect(safeFileName("../../etc/passwd", "x")).toBe("passwd");
    expect(safeFileName("a:b*c?.pdf", "x")).toBe("a_b_c_.pdf");
    expect(safeFileName("Report: Q3.pdf", "x")).toBe("Report_ Q3.pdf");
    expect(safeFileName("C:\\Users\\me\\out.pdf", "x")).toBe("out.pdf");
    expect(safeFileName("...", "fallback.pdf")).toBe("fallback.pdf");
    expect(safeFileName(undefined, "fallback.pdf")).toBe("fallback.pdf");
    expect(safeFileName(`${"n".repeat(300)}.pdf`, "x")).toHaveLength(200);
  });

  it("never overwrites: a second download gets a numbered name", async () => {
    await writeFile(path.join(dir, "out.pdf"), "keep me");
    const first = await downloadToDirectory(`${base}/file`, dir, "out.pdf");
    const second = await downloadToDirectory(`${base}/file`, dir, "out.pdf");
    expect(path.basename(first)).toBe("out (1).pdf");
    expect(path.basename(second)).toBe("out (2).pdf");
    expect(await readFile(path.join(dir, "out.pdf"), "utf8")).toBe("keep me");
    expect(await readFile(first, "utf8")).toBe("result-bytes");
  });

  it("reports an expired link instead of writing an empty file", async () => {
    await expect(downloadToDirectory(`${base}/missing`, dir, "gone.pdf")).rejects.toThrow(/expired/);
  });

  it("refuses non-https result links", async () => {
    await expect(downloadToDirectory("http://example.com/a.pdf", dir, "a.pdf")).rejects.toThrow(/isn't https/);
  });
});
