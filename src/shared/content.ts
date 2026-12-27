export type Content = string | ArrayBuffer;
export const MAX_TEXT = 1024 * 1024;
export const MAX_ATTACHMENT = 24 * 1024 * 1024;
// Only ordinary media and document files. Executable code, credentials, and
// Obsidian settings must never enter a sync because of an unknown extension.
const types: Record<string, string> = {
  md: "text/markdown",
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  epub: "application/epub+zip",
  zip: "application/zip",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  aac: "audio/aac",
  opus: "audio/opus",
  webm: "video/webm",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  m4v: "video/x-m4v",
  ogv: "video/ogg",
  csv: "text/csv",
  txt: "text/plain",
  rtf: "application/rtf",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
};
export function mime(path: string) {
  const pos = path.lastIndexOf(".");
  if (pos <= path.lastIndexOf("/")) return undefined;
  const ext = path.slice(pos + 1).toLowerCase();
  return Object.hasOwn(types, ext) ? types[ext] : undefined;
}
export const isNote = (path: string) => path.toLowerCase().endsWith(".md");
export const limitFor = (path: string) => (isNote(path) ? MAX_TEXT : MAX_ATTACHMENT);
export const sizeOf = (value: Content) =>
  typeof value === "string" ? new TextEncoder().encode(value).byteLength : value.byteLength;
export const compatible = (path: string, value: Content) =>
  isNote(path) ? typeof value === "string" && !value.includes("\0") : value instanceof ArrayBuffer;
export function equalBytes(a: Content, b: Content) {
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a),
    y = new Uint8Array(b);
  for (let i = 0; i < x.length; ++i) if (x[i] !== y[i]) return false;
  return true;
}
