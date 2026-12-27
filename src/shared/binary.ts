import { b64, encoder, ensure, safePath, type Action } from "./protocol";
import { isNote, MAX_ATTACHMENT } from "./content";

export const metaHeader = "x-dvs-file";
export function packet(a: Action) {
  if (a.kind !== "write" || !(a.change.content instanceof ArrayBuffer)) return;
  const { content, ...metadata } = a.change;
  ensure(safePath(metadata.path) && !isNote(metadata.path), "not_binary");
  ensure(content.byteLength <= MAX_ATTACHMENT, "too_large", 413);
  const envelope = { ...a, change: metadata, length: content.byteLength };
  return { header: b64(encoder.encode(JSON.stringify(envelope))), body: content };
}
export function unpack(data: string | null): {
  action: Extract<Action, { kind: "write" }>;
  length: number;
} {
  ensure(data && data.length < 8192 && /^[\w-]+$/.test(data), "bad_file_header");
  let envelope;
  try {
    const bytes = Uint8Array.from(atob(data.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
      c.charCodeAt(0),
    );
    envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    ensure(false, "bad_file_header");
  }
  ensure(
    envelope?.kind === "write" &&
      safePath(envelope.change?.path) &&
      !isNote(envelope.change.path) &&
      !Object.hasOwn(envelope.change, "content"),
    "bad_file_header",
  );
  ensure(
    Number.isInteger(envelope.length) && envelope.length >= 0 && envelope.length <= MAX_ATTACHMENT,
    "too_large",
    413,
  );
  return { action: envelope, length: envelope.length };
}
