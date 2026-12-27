import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture";
import { challenge, randomId } from "../src/shared/protocol";

const site = "https://lab.invalid",
  library = "allowed-lab",
  endpoint = site + "/mcp",
  cb = "http://127.0.0.1:5678/callback";
const googleRedirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const form = { "Content-Type": "application/x-www-form-urlencoded", Origin: site };
type Lab = Awaited<ReturnType<typeof fixture>>;
const loc = (r: { headers: { get: (k: string) => string | null } }) => new URL(r.headers.get("location")!);
function jar(r: { headers: { getSetCookie: () => string[] } }) {
  return r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}
async function lab(t: TestContext, mode = "read-write") {
  const f = await fixture(undefined, site, {
    MCP_LIBRARY_ID: library,
    MCP_LIBRARY_NAME: "Lab",
    MCP_ACCESS: mode,
  });
  t.after(() => f.dispose());
  const device = await f.connect();
  f.fake.nextId = library;
  assert.equal(
    (await device.api({ kind: "createLibrary", name: "Lab", opId: randomId() })).library.id,
    library,
  );
  return { f, device };
}
async function start(f: Lab, callback = cb, scope = "notes:read notes:write offline_access") {
  const req = await f.http("/oauth/register", {
    method: "POST",
    headers,
    body: JSON.stringify({
      client_name: "sample <script>",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(req.status, 201);
  const { client_id } = (await req.json()) as { client_id: string };
  const code_verifier = randomId(),
    state = randomId();
  const auth = new URLSearchParams({
    client_id,
    redirect_uri: callback,
    scope,
    state,
    resource: endpoint,
    response_type: "code",
    code_challenge: await challenge(code_verifier),
    code_challenge_method: "S256",
  });
  const consent = await f.http("/oauth/authorize?" + auth);
  assert.equal(consent.status, 200);
  const html = await consent.text();
  assert(!html.includes("sample <script>"));
  assert(html.includes("一个笔记库"));
  assert(!html.includes(">Lab<") && !html.includes(library));
  const handle = html.match(/name="handle" value="([^"]+)"/)![1];
  const approve = async (cookie = jar(consent), decision = "approve") =>
    f.http("/oauth/authorize", {
      method: "POST",
      headers: { ...form, cookie },
      body: new URLSearchParams({ handle, decision }).toString(),
    });
  const token = (params: Record<string, string>) =>
    f.http("/oauth/token", {
      method: "POST",
      headers: form,
      body: new URLSearchParams({ client_id, resource: endpoint, ...params }).toString(),
    });
  return { auth, approve, client_id, state, token, code_verifier };
}
async function link(f: Lab, callback = cb, scope?: string) {
  const x = await start(f, callback, scope);
  const step = await x.approve();
  assert.equal(step.status, 302);
  const google = loc(step);
  assert.equal(google.origin, "https://accounts.google.com");
  assert.equal(google.searchParams.get("scope"), "openid email");
  assert.equal(google.searchParams.get("redirect_uri"), site + "/oauth/callback");
  const redirect = await f.http(f.issue(google), { headers: { cookie: jar(step) } });
  assert.equal(redirect.status, 302, redirect.status === 302 ? "" : (await redirect.text()).slice(-295));
  const result = loc(redirect);
  assert.equal(result.origin + result.pathname, callback);
  assert.equal(result.searchParams.get("state"), x.state);
  assert.equal(result.searchParams.get("iss"), site);
  const exchange = {
    grant_type: "authorization_code",
    code: result.searchParams.get("code")!,
    code_verifier: x.code_verifier,
    redirect_uri: callback,
  };
  const response = await x.token(exchange);
  const data = (await response.json()) as { access_token: string; refresh_token: string; scope: string };
  assert.equal(response.status, 200, JSON.stringify(Object.keys(data)));
  assert(data.access_token && data.refresh_token);
  return { ...x, ...data, exchange };
}
async function rpc(f: Lab, token: string, method: string, params: unknown = {}) {
  const res = await f.http("/mcp", {
    method: "POST",
    headers: { ...headers, Authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  const x = (await res.json()) as { result: Record<string, any>; error?: { code: number } };
  assert(!x.error, JSON.stringify(x.error));
  return x.result;
}
const call =
  (f: Lab, token: string) =>
  (name: string, args: Record<string, unknown> = {}) =>
    rpc(f, token, "tools/call", { name, arguments: args });
const result = (r: Record<string, any>) => {
  assert(!r.isError, r.content?.[0]?.text);
  return r.structuredContent;
};
const error = (r: Record<string, any>, expected: string) => {
  assert(r.isError);
  assert(r.content[0].text.includes(expected), r.content[0].text);
};

test("MCP is off without a pinned vault, rejects anonymous requests and advertises OAuth PKCE without leaking vault names", async (t) => {
  const off = await fixture();
  t.after(() => off.dispose());
  assert.equal((await off.http("/mcp")).status, 404);
  const { f } = await lab(t);
  const challenge = await f.http("/mcp", { method: "POST", headers, body: "{}" });
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("www-authenticate")!, /oauth-protected-resource\/mcp/);
  const doc = (await (await f.http("/.well-known/oauth-protected-resource/mcp")).json()) as {
    resource: string;
  };
  assert.equal(doc.resource, endpoint);
  const meta = (await (await f.http("/.well-known/oauth-authorization-server")).json()) as {
    code_challenge_methods_supported: string[];
  };
  assert(meta.code_challenge_methods_supported.includes("S256"));
  assert(!JSON.stringify(meta).includes(library));
});
test("MCP OAuth prevents unsolicited consent, wrong account, unsafe callbacks and wrong target", async (t) => {
  const { f } = await lab(t);
  for (const address of [
    "https://evil.invalid/callback",
    "http://localhost.evil.invalid/callback",
    "https://chatgpt.com/connector_platform_oauth_redirect?x=abc",
    "http://127.0.0.1:8080/private",
  ]) {
    const r = await f.http("/oauth/register", {
      method: "POST",
      headers,
      body: JSON.stringify({
        redirect_uris: [address],
        client_name: "test",
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(r.status, 400);
  }
  const flow = await start(f);
  const changed = new URLSearchParams(flow.auth);
  changed.set("resource", "https://other.invalid/mcp");
  assert((await f.http("/oauth/authorize?" + changed)).status >= 400);
  assert((await flow.approve("")).status >= 400);
  const wrong = await start(f);
  const step = await wrong.approve();
  f.fake.replaceEmail = "different@example.invalid";
  assert.equal((await f.http(f.issue(loc(step)), { headers: { cookie: jar(step) } })).status, 403);
  const deny = await start(f);
  const denied = await deny.approve(undefined, "deny");
  assert.equal(loc(denied).searchParams.get("error"), "access_denied");
});
test("ChatGPT OAuth and Codex clients get separate revocable grants, read-only grants have no write tools", async (t) => {
  const { f, device } = await lab(t);
  const c = await link(f, googleRedirect, "notes:read offline_access");
  const init = await rpc(f, c.access_token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  assert(init.capabilities.tools);
  const visible = (await rpc(f, c.access_token, "tools/list")).tools.map((t: { name: string }) => t.name);
  assert.deepEqual(visible.sort(), ["fetch", "recall_memory", "search", "vault_status"]);
  await assert.rejects(
    call(f, c.access_token)("create_note", { path: "x.md", text: "x", operation_id: randomId() }),
    /Tool create_note not found/,
  );
  const fresh = await c.token({ grant_type: "refresh_token", refresh_token: c.refresh_token });
  assert.equal(fresh.status, 200);
  const token = ((await fresh.json()) as { access_token: string }).access_token;
  const connected = (await device.api({ kind: "devices" })).devices.find((x: { name: string }) =>
    x.name.includes("ChatGPT"),
  );
  assert(connected);
  await device.api({ kind: "revoke", device: connected.id });
  const revoked = await f.http("/mcp", {
    method: "POST",
    headers: { ...headers, Authorization: "Bearer " + token },
    body: "{}",
  });
  assert.equal(revoked.status, 401);
  assert.equal((await device.api({ kind: "libraries" })).libraries.length, 1);
});
test("notes stay in one vault, use normal Drive receipts and reject stale, duplicate, conflicting or destructive changes", async (t) => {
  const { f, device } = await lab(t);
  const c = await link(f),
    use = call(f, c.access_token);
  const names = (await rpc(f, c.access_token, "tools/list")).tools.map((x: { name: string }) => x.name);
  assert.deepEqual(names.sort(), [
    "append_note",
    "create_note",
    "edit_note",
    "fetch",
    "recall_memory",
    "record_memory",
    "search",
    "vault_status",
  ]);
  const other = (await device.api({ kind: "createLibrary", name: "Other", opId: randomId() })).library.id;
  const upload = (root: string, path: string, content: string, conflictOf?: string) =>
    device.api({
      kind: "write",
      library: root,
      change: { base: null, path, content, conflictOf, opId: randomId() },
    });
  await upload(other, "private.md", "not visible");
  const path = "项目/进度.md",
    text = "# 本周\n\n第一次记录";
  const add = { path, text, operation_id: randomId() };
  const created = result(await use("create_note", add));
  assert.equal(created.path, path);
  assert.equal(result(await use("create_note", add)).revision, created.revision);
  error(await use("create_note", { ...add, text: "two" }), "operation_reused");
  error(await use("create_note", { ...add, operation_id: randomId() }), "exists");
  assert.equal(result(await use("search", { query: "not visible" })).results.length, 0);
  assert.equal(result(await use("search", { query: "第一次记录" })).results[0].id, path);
  const note = result(await use("fetch", { id: path }));
  assert.equal(note.text, text);
  assert.equal(note.revision, created.revision);
  const append = { path, expected_revision: note.revision, text: "第二次记录", operation_id: randomId() };
  const second = result(await use("append_note", append));
  assert.equal(result(await use("append_note", append)).revision, second.revision);
  error(await use("append_note", { ...append, operation_id: randomId() }), "stale_revision");
  const edit = {
    path,
    expected_revision: second.revision,
    old_text: "第二次记录",
    new_text: "最后一次记录",
    operation_id: randomId(),
  };
  result(await use("edit_note", edit));
  const live = result(await use("fetch", { id: path }));
  assert(live.text.includes("第一次记录") && live.text.endsWith("最后一次记录"));
  const hist = (await device.api({ kind: "history", library })).versions;
  assert.equal(hist.length, 2);
  const list = await device.api({ kind: "list", library, center: true });
  assert.equal(list.entries.length, 1);
  for (const bad of [
    "../secret.md",
    ".obsidian/a.md",
    "_Local/secret.md",
    "a.png",
    "private.md/../x.md",
    "note (冲突 ffeeffeeffee).md",
  ]) {
    assert(
      (await use("create_note", { path: bad, text: "blocked", operation_id: randomId() })).isError,
      bad,
    );
  }
  assert(
    (await use("create_note", { path: "x.md", text: "no", library: other, operation_id: randomId() }))
      .isError,
  );
  await upload(library, "项目/进度 (冲突 ffeeffeeffee).md", "new variant", list.entries[0].id);
  error(
    await use("append_note", { ...append, expected_revision: live.revision, operation_id: randomId() }),
    "open_conflict",
  );
  assert.equal((await device.api({ kind: "list", library: other })).entries.length, 1);
});
test("metadata-only increments leave a verified content revision valid, but changes in bytes or identity do not", async (t) => {
  const { f, device } = await lab(t);
  const c = await link(f),
    use = call(f, c.access_token);
  const path = "metadata.md";
  const created = result(await use("create_note", { path, text: "alpha", operation_id: randomId() }));
  const raw = [...f.db.values()].find((v) => v.name === path)!;
  raw.version = String(Number(raw.version) + 1);
  assert.equal(result(await use("fetch", { id: path })).revision, created.revision);
  const update = { path, expected_revision: created.revision, text: "sdk", operation_id: randomId() };
  const changed = result(await use("append_note", update));
  assert.equal(f.db.get(raw.id)!.body, "alpha\nsdk");
  const base = (await device.api({ kind: "list", library })).entries[0];
  await device.api({
    kind: "write",
    library,
    change: { path, base, content: "independent edit", opId: randomId() },
  });
  error(
    await use("append_note", { ...update, expected_revision: changed.revision, operation_id: randomId() }),
    "stale_revision",
  );
  const other = result(await use("fetch", { id: path }));
  const fresh = f.db.get(raw.id)!;
  f.db.delete(raw.id);
  const id = randomId();
  f.db.set(id, { ...fresh, id });
  error(
    await use("append_note", { ...update, expected_revision: other.revision, operation_id: randomId() }),
    "stale_revision",
  );
  assert.equal(f.db.get(id)!.body, "independent edit");
});
test("a confirmed keep-both file is an ordinary independent note", async (t) => {
  const { f, device } = await lab(t);
  const c = await link(f),
    use = call(f, c.access_token);
  const path = "idea.md",
    copy = "idea (冲突 ab12ab12ab12).md";
  const put = async (path: string, content: string, conflictOf?: string) =>
    (
      await device.api({
        kind: "write",
        library,
        change: { path, content, conflictOf, base: null, opId: randomId() },
      })
    ).entry;
  const main = await put(path, "a"),
    variant = await put(copy, "b", main.id);
  assert((await use("fetch", { id: copy })).isError);
  await device.api({
    kind: "resolve",
    library,
    resolution: { main, variant, opId: randomId(), choice: "both" },
  });
  const kept = result(await use("fetch", { id: copy }));
  assert.equal(kept.text, "b");
  result(
    await use("append_note", {
      path: copy,
      expected_revision: kept.revision,
      operation_id: randomId(),
      text: "change",
    }),
  );
  assert.equal(f.db.get(variant.id)!.body, "b\nchange");
});
test("a lost Drive acknowledgment or failed backup cannot duplicate a note block", async (t) => {
  const { f, device } = await lab(t);
  const c = await link(f),
    use = call(f, c.access_token);
  const path = "log.md";
  const base = result(await use("create_note", { path, text: "start", operation_id: randomId() }));
  const step = { path, text: "arrives once", expected_revision: base.revision, operation_id: randomId() };
  f.fake.backupFailure = true;
  assert((await use("append_note", step)).isError);
  f.fake.backupFailure = false;
  assert.equal(result(await use("fetch", { id: path })).text, "start");
  f.fake.dropNext = true;
  assert((await use("append_note", step)).isError);
  const retry = result(await use("append_note", step));
  assert.equal(retry.replayed, true);
  const final = result(await use("fetch", { id: path }));
  assert.equal(final.text, "start\narrives once");
  assert.equal(final.revision, retry.revision);
  assert.equal((await device.api({ kind: "history", library })).versions.length, 1);
});
test("bounded full-text pagination, exact unique edits and Unicode-safe continuation", async (t) => {
  const { f, device } = await lab(t);
  const c = await link(f),
    use = call(f, c.access_token);
  const put = (path: string, content: string) =>
    device.api({ kind: "write", library, change: { opId: randomId(), path, base: null, content } });
  for (let i = 0; i < 9; i++) await put("notes/p" + i + ".md", "two two");
  const path = "notes/zz.md",
    body = "a".repeat(23999) + "🚀\n末尾标记\n";
  await put(path, body);
  const first = result(await use("search", { query: "末尾标记", folder: "notes" }));
  assert.deepEqual(first.results, []);
  assert(first.next_offset > 0);
  const tail = result(
    await use("search", { query: "末尾标记", folder: "notes", offset: first.next_offset }),
  );
  assert.equal(tail.results[0].id, path);
  const one = result(await use("fetch", { id: path }));
  assert.equal(one.next_offset, 23999);
  error(await use("fetch", { id: path, offset: one.next_offset }), "stale_revision");
  const two = result(
    await use("fetch", { id: path, offset: one.next_offset, expected_revision: one.revision }),
  );
  assert.equal(one.text + two.text, body);
  const id = "notes/p0.md",
    rev = result(await use("fetch", { id })).revision;
  const edit = {
    path: id,
    old_text: "two",
    new_text: "word",
    operation_id: randomId(),
    expected_revision: rev,
  };
  error(await use("edit_note", edit), "ambiguous_text");
  error(await use("edit_note", { ...edit, old_text: "absent" }), "text_not_found");
  error(await use("edit_note", { ...edit, old_text: "two two", new_text: " " }), "empty_text");
  assert.equal(result(await use("fetch", { id })).text, "two two");
});
test("one device can be disconnected without interrupting another and MCP never accepts sync credentials", async (t) => {
  const { f, device } = await lab(t);
  const codex = await link(f),
    hosted = await link(f, googleRedirect);
  const list = await device.api({ kind: "devices" });
  const local = list.devices.find((x: { name: string }) => x.name.includes("Codex"));
  assert(local);
  const unauthorized = async (access: string, origin?: string) =>
    f.http("/mcp", {
      method: "POST",
      headers: { ...headers, Authorization: "Bearer " + access, ...(origin ? { Origin: origin } : {}) },
      body: "{}",
    });
  assert.equal((await unauthorized(device.device + "." + device.secret)).status, 401);
  assert.equal((await unauthorized(codex.access_token, "https://untrusted.invalid")).status, 403);
  await device.api({ kind: "revoke", device: local.id });
  assert.equal((await unauthorized(codex.access_token)).status, 401);
  assert.equal(result(await call(f, hosted.access_token)("vault_status")).vault, "Lab");
  await device.api({ kind: "disconnect" });
  assert.equal((await unauthorized(hosted.access_token)).status, 401);
});
test("OAuth grants remain read-only when requests omit write scope, with no direct sync or cross-origin fallback", async (t) => {
  const { f } = await lab(t);
  const flow = await start(f);
  const other = new URLSearchParams(flow.auth);
  other.set("scope", "notes:read unrestricted");
  assert((await f.http("/oauth/authorize?" + other)).status >= 400);
  const unsafe = new URLSearchParams(flow.auth);
  unsafe.set("code_challenge_method", "plain");
  assert((await f.http("/oauth/authorize?" + unsafe)).status >= 400);
  const c = await link(f, cb, "notes:read");
  assert.equal((await f.dispatch("/v1/sync", { kind: "libraries" }, c.access_token)).status, 401);
  const r = await f.visit("https://other.invalid", "/mcp", {});
  assert(r.status >= 400);
  assert.equal(result(await call(f, c.access_token)("vault_status")).access, "read");
});
test("two independent connections cannot both update one revision", async (t) => {
  const { f, device } = await lab(t);
  const a = call(f, (await link(f)).access_token),
    b = call(f, (await link(f, googleRedirect)).access_token);
  const path = "race.md";
  const note = result(await a("create_note", { path, text: "shared", operation_id: randomId() }));
  const writes = await Promise.all(
    [a, b].map((fn, i) =>
      fn("append_note", {
        path,
        text: "change-" + i,
        expected_revision: note.revision,
        operation_id: randomId(),
      }),
    ),
  );
  assert.equal(writes.filter((r) => !r.isError).length, 1);
  error(writes.find((r) => r.isError)!, "stale_revision");
  assert.match(result(await b("fetch", { id: path })).text, /^shared\nchange-[01]$/);
  assert.equal((await device.api({ kind: "history", library })).versions.length, 1);
});
test("UTF-8 notes keep their original leading mark and CRLF on append or targeted replacement", async (t) => {
  const { f } = await lab(t);
  const a = call(f, (await link(f)).access_token);
  const path = "换行.md";
  const note = result(
    await a("create_note", { path, text: "\ufeff# 题目\r\n原文", operation_id: randomId() }),
  );
  const changed = result(
    await a("append_note", {
      path,
      text: "\r\n第二段\n第三段",
      expected_revision: note.revision,
      operation_id: randomId(),
    }),
  );
  result(
    await a("edit_note", {
      path,
      old_text: "第二段",
      new_text: "新段\n接续",
      expected_revision: changed.revision,
      operation_id: randomId(),
    }),
  );
  assert.equal(
    result(await a("fetch", { id: path })).text,
    "\ufeff# 题目\r\n原文\r\n新段\r\n接续\r\n第三段",
  );
});

const manage = "notes:read notes:write files:manage offline_access";
const op = () => randomId();
test("file management needs a distinct explicit grant; ordinary OAuth clients cannot invoke it", async (t) => {
  const { f } = await lab(t, "manage");
  const a = await link(f, cb, "notes:read notes:write offline_access");
  const b = await link(f, googleRedirect, manage);
  const names = async (token: string) =>
    (await rpc(f, token, "tools/list")).tools.map((v: { name: string }) => v.name);
  for (const name of ["list_files", "read_attachment", "write_attachment", "rename_file", "trash_file"]) {
    assert((await names(a.access_token)).includes(name));
    assert((await names(b.access_token)).includes(name));
  }
  const put = (await rpc(f, b.access_token, "tools/list")).tools.find(
    (v: { name: string }) => v.name === "write_attachment",
  );
  assert.deepEqual(put._meta["openai/fileParams"], ["file"]);
  const limited = call(f, a.access_token);
  for (const [name, args] of [
    ["list_files", {}],
    ["trash_file", { path: "name.md", operation_id: op(), expected_revision: "a".repeat(64) }],
    ["write_attachment", { path: "a.png", operation_id: op(), data_base64: "YWJj" }],
  ] as const) {
    const denied = await limited(name, args);
    assert(denied.isError);
    assert.match(denied._meta["mcp/www_authenticate"][0], /insufficient_scope/);
    assert.match(denied._meta["mcp/www_authenticate"][0], /files:manage/);
  }
  assert.equal(result(await limited("vault_status")).file_management, false);
  assert.equal((await rpc(f, b.access_token, "tools/list")).tools.length, 13);
  assert.deepEqual(put.inputSchema.properties.file.required.sort(), ["download_url", "file_id"]);
});
test("a versioned rename and reversible trash propagate by stable ID, archive the originals and are safe to replay", async (t) => {
  const { f, device } = await lab(t, "manage");
  const use = call(f, (await link(f, cb, manage)).access_token);
  const path = "old.md",
    to = "work/new.md";
  const made = result(await use("create_note", { path, text: "preserve", operation_id: op() }));
  const original = (await device.api({ kind: "list", library })).entries[0];
  const rename = { path, new_path: to, operation_id: op(), expected_revision: made.revision };
  assert((await use("rename_file", { ...rename, new_path: ".obsidian/x.md" })).isError);
  assert((await use("rename_file", { ...rename, new_path: "x.png" })).isError);
  const moved = result(await use("rename_file", rename));
  assert.equal(moved.path, to);
  assert.equal(result(await use("rename_file", rename)).revision, moved.revision);
  assert.equal((await device.api({ kind: "list", library })).entries[0].id, original.id);
  assert.equal(result(await use("fetch", { id: to })).text, "preserve");
  assert(
    (await use("trash_file", { path: to, operation_id: op(), expected_revision: made.revision })).isError,
  );
  const trash = { path: to, operation_id: op(), expected_revision: moved.revision };
  f.fake.backupFailure = true;
  assert((await use("trash_file", trash)).isError);
  assert.equal(f.db.get(original.id)?.trashed, false);
  f.fake.backupFailure = false;
  const receipt = result(await use("trash_file", trash));
  assert(receipt.trashed && receipt.undo_days === 30);
  assert(result(await use("trash_file", trash)).replayed);
  const listing = await device.api({ kind: "list", library, center: true });
  assert.equal(listing.entries.length, 0);
  assert.equal(listing.retired[0].id, original.id);
  assert(f.db.get(original.id)?.trashed);
  const old = (await device.api({ kind: "history", library })).versions;
  assert.deepEqual(old.map((v: { reason: string }) => v.reason).sort(), ["rename", "trash"]);
  const restore = await device.api({
    kind: "restore",
    library,
    snapshot: old.find((v: { reason: string }) => v.reason === "trash").id,
    opId: op(),
  });
  assert.equal(f.db.get(restore.entry.id)?.body, "preserve");
  assert.notEqual(restore.entry.id, original.id);
});
test("attachment read, versioned write, rename and trash are byte-accurate and never accept an arbitrary download URL", async (t) => {
  const { f, device } = await lab(t, "manage");
  const use = call(f, (await link(f, cb, manage)).access_token);
  const path = "images/pic.png",
    new_path = "images/other.png",
    bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 42, 9, 1]);
  const data_base64 = bytes.toString("base64");
  const make = { path, data_base64, operation_id: op() };
  assert((await use("write_attachment", { path: "file.md", operation_id: op(), data_base64 })).isError);
  assert(
    (
      await use("write_attachment", {
        path,
        operation_id: op(),
        file: { download_url: "https://not-an-upload.invalid/x", file_id: "test" },
      })
    ).isError,
  );
  const added = result(await use("write_attachment", make));
  assert.equal(added.bytes, bytes.length);
  assert((await use("write_attachment", { ...make, operation_id: op() })).isError);
  const files = result(await use("list_files", { kind: "attachment" })).files;
  assert.equal(files.length, 1);
  assert.equal(files[0].revision, added.revision);
  const read = result(await use("read_attachment", { path, format: "base64" }));
  assert.equal(read.data_base64, data_base64);
  const next = result(
    await use("write_attachment", {
      path,
      expected_revision: added.revision,
      operation_id: op(),
      data_base64: Buffer.concat([bytes, Buffer.from("new")]).toString("base64"),
    }),
  );
  error(
    await use("trash_file", { path, expected_revision: added.revision, operation_id: op() }),
    "stale_revision",
  );
  const moved = result(
    await use("rename_file", { path, new_path, expected_revision: next.revision, operation_id: op() }),
  );
  assert.equal(moved.path, new_path);
  assert.equal(
    result(
      await use("read_attachment", {
        path: new_path,
        format: "base64",
        offset: 4,
        expected_revision: moved.revision,
      }),
    ).data_base64,
    Buffer.concat([bytes.subarray(4), Buffer.from("new")]).toString("base64"),
  );
  result(
    await use("trash_file", { path: new_path, expected_revision: moved.revision, operation_id: op() }),
  );
  const after = await device.api({ kind: "list", library, center: true, includeAttachments: true });
  assert.equal(after.entries.length, 0);
  assert.equal(after.retired.length, 1);
  assert.equal((await device.api({ kind: "history", library })).versions.length, 3);
});

test("record_memory groups engineering events by month and video stages by topic without storing secrets or duplicating retries", async (t) => {
  const { f, device } = await lab(t, "manage"),
    use = call(f, (await link(f, cb, manage)).access_token);
  const a = {
    project: "Sample",
    date: "2026-07-04",
    kind: "bug",
    title: "修复上传重试",
    summary: "确认响应丢失导致重复追加记录。",
    verification: "中断网络后重新提交，正文只出现一次。",
    source: "commit abcdef",
  };
  const created = result(await use("record_memory", a));
  assert.equal(created.path, "30 Projects/Sample/2026-07 开发记录.md");
  assert.equal(result(await use("record_memory", a)).duplicate, true);
  const next = result(
    await use("record_memory", {
      ...a,
      kind: "decision",
      title: "继续使用版本检查",
      summary: "允许同时处理独立编辑。",
    }),
  );
  assert.equal(next.path, created.path);
  const note = result(await use("fetch", { id: next.path }));
  assert.equal(note.text.split("修复上传重试").length, 2);
  assert(note.text.includes("继续使用版本检查"));
  const idea = {
    project: "夜空",
    date: "2026-07-04",
    kind: "video",
    stage: "选题",
    title: "银河的颜色",
    summary: "用一组不同曝光时长的照片作比较。",
  };
  const video = result(await use("record_memory", idea));
  assert.equal(video.path, "40 Videos/夜空/银河的颜色.md");
  assert.equal(
    result(await use("record_memory", { ...idea, stage: "制作", summary: "完成粗剪。" })).path,
    video.path,
  );
  const old = await device.api({ kind: "history", library });
  assert.equal(old.versions.length, 2);
  for (const summary of [
    "api_key = demo-credential-not-real",
    "Authorization: Bearer example-token-string",
    "https://example.invalid/a?token=private",
    "user: hello\nassistant: world",
  ]) {
    error(await use("record_memory", { ...a, summary }), "sensitive_input");
  }
  assert((await use("record_memory", { ...a, project: "../bad" })).isError);
  assert((await use("record_memory", { ...a, date: "2026-02-31" })).isError);
  assert.equal((await device.api({ kind: "list", library })).entries.length, 2);
});
test("recall ranks titles, project context and CJK body terms, refreshes edited entries and filters removed notes", async (t) => {
  const { f, device } = await lab(t, "manage"),
    use = call(f, (await link(f, cb, manage)).access_token);
  const create = async (path: string, text: string) =>
    (
      await device.api({
        kind: "write",
        library,
        change: { base: null, path, content: text, opId: randomId() },
      })
    ).entry;
  const src = await create(
    "30 Projects/Alpha/2026-09 开发记录.md",
    "# Alpha\n## 2026-09-12 · 修复 · 登录故障\n回调校验导致手机授权失败，已改正回跳地址。",
  );
  await create("30 Projects/Beta/2026-09 开发记录.md", "手机授权失败，故障记录。");
  await create("40 Videos/节目/手机拍摄.md", "选题：手机授权失败如何处理");
  for (let i = 0; i < 12; i++) await create("archive/noise" + i + ".md", "普通洗衣记录");
  const answer = result(await use("recall_memory", { project: "Alpha", query: "手机授权失败", limit: 3 }));
  assert.equal(answer.results[0].path, src.path);
  assert(answer.results[0].excerpt.includes("回调校验"));
  assert.equal(answer.indexed, 15);
  const video = result(await use("recall_memory", { area: "video", query: "手机授权", limit: 3 }));
  assert.equal(video.results.length, 1);
  assert(video.results[0].path.startsWith("40 Videos/"));
  const newRevision = result(
    await use("edit_note", {
      path: src.path,
      old_text: "回调校验",
      new_text: "证书过期",
      expected_revision: answer.results[0].revision,
      operation_id: op(),
    }),
  );
  assert.equal(result(await use("recall_memory", { query: "回调校验" })).results.length, 0);
  assert.equal(result(await use("recall_memory", { query: "证书过期" })).results[0].path, src.path);
  result(
    await use("trash_file", {
      path: src.path,
      expected_revision: newRevision.revision,
      operation_id: op(),
    }),
  );
  assert.equal(result(await use("recall_memory", { query: "证书过期" })).results.length, 0);
});
test("hosted file reference is consumed once, never followed across redirects and never receives credentials", async (t) => {
  const { f } = await lab(t, "manage");
  const use = call(f, (await link(f, googleRedirect, manage)).access_token);
  const file = {
    download_url: "https://upload.oaiusercontent.com/example",
    file_id: "file-one",
    file_name: "asset.pdf",
  };
  const args = { file, path: "one/asset.pdf", operation_id: op() };
  const added = result(await use("write_attachment", args));
  assert.equal(added.bytes, 5);
  assert(
    result(
      await use("write_attachment", {
        ...args,
        file: { ...file, download_url: file.download_url + "?renewed=1" },
      }),
    ).replayed,
  );
  const read = result(await use("read_attachment", { path: args.path, format: "base64" }));
  assert.deepEqual([...Buffer.from(read.data_base64, "base64")], [0, 255, 1, 2, 3]);
  error(
    await use("write_attachment", {
      file: { ...file, download_url: "https://upload.oaiusercontent.com/next" },
      path: "two.pdf",
      operation_id: op(),
    }),
    "file_download_failed",
  );
  error(
    await use("write_attachment", {
      file: { ...file, file_name: "virus.exe" },
      path: "two.pdf",
      operation_id: op(),
    }),
    "wrong_format",
  );
  assert.equal(result(await use("list_files")).files.length, 1);
});
test("a pending trash operation can retry after Drive reconnects but never removes a later edit", async (t) => {
  const { f, device } = await lab(t, "manage");
  const use = call(f, (await link(f, cb, manage)).access_token);
  const path = "another.md",
    base = result(await use("create_note", { path, text: "this text", operation_id: op() }));
  const original = (await device.api({ kind: "list", library })).entries[0];
  const args = { path, expected_revision: base.revision, operation_id: op() };
  f.fake.trashFailure = true;
  error(await use("trash_file", args), "trash_pending");
  assert(!f.db.get(original.id)!.trashed);
  f.fake.trashFailure = false;
  assert(result(await use("trash_file", args)).trashed);
  assert.equal((await device.api({ kind: "list", library })).entries.length, 0);
  assert(f.db.get(original.id)!.trashed);
  assert.equal((await device.api({ kind: "history", library })).versions.length, 1);
});
test("automatic work recording preserves CRLF and rejects troubleshooting secrets", async (t) => {
  const { f, device } = await lab(t);
  const use = call(f, (await link(f)).access_token);
  const path = "30 Projects/demo/2026-06 开发记录.md";
  await device.api({
    kind: "write",
    library,
    change: { opId: op(), path, base: null, content: "# 日志\r\n已有内容\r\n" },
  });
  const event = {
    date: "2026-06-12",
    project: "demo",
    kind: "progress",
    title: "文档整理",
    summary: "新内容",
  };
  result(await use("record_memory", event));
  const latest = result(await use("fetch", { id: path })).text;
  assert(latest.startsWith("# 日志\r\n已有内容\r\n\r\n## "));
  assert(!latest.replaceAll("\r\n", "").includes("\n"));
  for (const sample of [
    "https://server.example.invalid/tool?sig=redacted",
    "password: example-value",
    "sk-not-a-real-credential123456",
    "验证码：123456",
  ]) {
    error(await use("record_memory", { ...event, next: sample }), "sensitive_input");
  }
});

test("memory results distinguish source notes and unreviewed guides and include a verified path to the evidence", async (t) => {
  const { f, device } = await lab(t);
  const use = call(f, (await link(f)).access_token);
  const guide = "20 Wiki/Entities/Example.md";
  for (const [path, content] of [
    ["10 Raw/Web/article.md", "This is a source text."],
    [
      guide,
      '---\ntype: entity\norigin: migration_guide\nreview_state: needs_review\nsource_refs:\n  - "[[10 Raw/Web/article]]"\n---\n# Example\n\nAn example entry for a project.',
    ],
  ]) {
    await device.api({ kind: "write", library, change: { path, base: null, content, opId: op() } });
  }
  const row = result(await use("recall_memory", { query: "Example" })).results[0];
  assert.equal(row.path, guide);
  assert.equal(row.source_kind, "migration_guide");
  assert(row.needs_review);
  assert.deepEqual(row.source_refs, ["10 Raw/Web/article"]);
  assert.equal(result(await use("fetch", { id: guide })).source_kind, "migration_guide");
  assert.equal(result(await use("fetch", { id: "10 Raw/Web/article.md" })).source_kind, "raw");
});
