import test from "node:test";
import assert from "node:assert/strict";
import { initialSecrets } from "../scripts/bootstrap";
const urls = ["https://first.example.org/google/callback", "https://second.example.org/google/callback"];
const web = {
  client_id: "fixture.apps.googleusercontent.com",
  client_secret: "fixture",
  redirect_uris: urls,
};
test("deployment helper uses only registered callbacks and a single Google identity", () => {
  const v = initialSecrets(web, "Owner@Example.Org", urls);
  assert.equal(v.APP_ORIGIN, "https://first.example.org");
  assert.equal(v.ADDITIONAL_ORIGINS, "https://second.example.org");
  assert.equal(v.OAUTH_CALLBACK_PATH, "/google/callback");
  assert.equal(v.ALLOWED_EMAIL, "owner@example.org");
  assert.equal(Buffer.from(v.WRAP_KEY, "base64url").byteLength, 32);
  assert.throws(() =>
    initialSecrets(web, "a@example.org", ["https://unregistered.example.org/google/callback"]),
  );
  assert.throws(() => initialSecrets(web, "a@example.org,b@example.org", urls));
  assert.throws(() => initialSecrets({}, "owner@example.org", urls));
});
test("self-hosting rejects wildcard domains, reserved endpoints and access tokens in URLs", () => {
  for (const candidate of [
    "https://*.example.org/cb",
    "https://first.example.org/oauth/start",
    "https://first.example.org/oauth/finish",
    "https://first.example.org/v1/sync",
    "https://first.example.org/cb?q=1",
    "https://first.example.org/cb#id",
    "https://x@first.example.org/cb",
    "http://first.example.org/cb",
  ]) {
    assert.throws(() =>
      initialSecrets({ ...web, redirect_uris: [candidate] }, "owner@example.org", [candidate]),
    );
  }
});
