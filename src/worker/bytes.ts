import { ensure } from "../shared/protocol";
import { metaHeader, unpack } from "../shared/binary";
import { MAX_ATTACHMENT } from "../shared/content";

// The size comes from previously checked metadata. Never allocate against the
// transport's Content-Length alone, and fail closed on short or overlong bodies.
export async function bytesOf(message: Request | Response, size: number) {
  ensure(Number.isSafeInteger(size) && size >= 0 && size <= MAX_ATTACHMENT, "too_large", 413);
  const declared = message.headers.get("content-length");
  if (declared !== null && !message.headers.has("content-encoding"))
    ensure(Number(declared) === size, "file_changed", 409);
  const reader = message.body?.getReader();
  const buffer = new ArrayBuffer(size);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        ensure(offset + value.byteLength <= size, "file_changed", 409);
        bytes.set(value, offset);
        offset += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  ensure(offset === size, "file_changed", 409);
  return buffer;
}
export async function receiveBinary(req: Request) {
  const { action, length } = unpack(req.headers.get(metaHeader));
  action.change.content = await bytesOf(req, length);
  return action;
}
export function binaryResponse(bytes: ArrayBuffer) {
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "attachment",
    },
  });
}
