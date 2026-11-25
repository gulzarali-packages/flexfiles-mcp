import type { FileKind } from "../api/types.js";

// What kind of file a local path holds, judged from its first bytes, the way
// the FlexFiles API does it (flexfiles-be src/lib/FileKind.py). The local
// package is stricter than the API: a file whose kind can't be told is never
// uploaded, so a prompt can't make the assistant send keys, .env files or
// archives just by naming them.

export const HEAD_BYTES = 1024;

export const KIND_NOUNS: Record<FileKind, string> = {
  pdf: "PDF",
  image: "image",
  word: "Word",
  html: "HTML",
};

const startsWith = (head: Uint8Array, signature: number[], offset = 0) =>
  signature.every((byte, index) => head[offset + index] === byte);

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

function containsPdfHeader(head: Uint8Array): boolean {
  const marker = ascii("%PDF-");
  for (let index = 0; index + marker.length <= Math.min(head.length, HEAD_BYTES); index += 1) {
    if (startsWith(head, marker, index)) return true;
  }
  return false;
}

function isImage(head: Uint8Array): boolean {
  return (
    startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || // PNG
    startsWith(head, [0xff, 0xd8, 0xff]) || // JPEG
    startsWith(head, ascii("GIF87a")) ||
    startsWith(head, ascii("GIF89a")) ||
    // BMP: "BM", 4 bytes of file size, then 4 reserved zero bytes.
    (startsWith(head, ascii("BM")) && startsWith(head, [0, 0, 0, 0], 6)) ||
    startsWith(head, [0x49, 0x49, 0x2a, 0x00]) || // TIFF, little-endian
    startsWith(head, [0x4d, 0x4d, 0x00, 0x2a]) || // TIFF, big-endian
    (startsWith(head, ascii("RIFF")) && startsWith(head, ascii("WEBP"), 8)) ||
    startsWith(head, [0x00, 0x00, 0x01, 0x00]) // ICO
  );
}

function looksLikeText(head: Uint8Array): boolean {
  return head.length > 0 && !head.includes(0);
}

function startsLikeHtml(head: Uint8Array): boolean {
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(head.subarray(0, 512))
    .replace(/^﻿/, "")
    .trimStart()
    .toLowerCase();
  return text.startsWith("<!doctype html") || text.startsWith("<html");
}

/** The file's kind, or null when it isn't a PDF, image, Word or HTML file. */
export function detectFileKind(head: Uint8Array, fileName: string): FileKind | null {
  if (containsPdfHeader(head)) return "pdf";
  if (isImage(head)) return "image";
  // Legacy .doc (OLE2 compound file).
  if (startsWith(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return /\.doc$/i.test(fileName) ? "word" : null;
  }
  // .docx is a ZIP like .xlsx, .pptx and any archive: only trust it with
  // the .docx name.
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) {
    return /\.docx$/i.test(fileName) ? "word" : null;
  }
  if (looksLikeText(head) && (startsLikeHtml(head) || /\.html?$/i.test(fileName))) {
    return "html";
  }
  return null;
}
