import assert from "node:assert/strict";
import test from "node:test";
import { createHarness, writeAppJson } from "./harness";

test("open page sends the visitor to the app through its deep link", async (t) => {
  const { app, appsDir } = await createHarness(t);
  await writeAppJson(appsDir, "com.company.crm", {
    name: `CRM <script>"x"</script>`,
    packageName: "com.company.crm",
  });

  const response = await app.inject("/open/apps/com.company.crm");

  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers["content-type"]), /^text\/html/);
  assert.match(response.body, /href="testflight:\/\/apps\/com\.company\.crm"/);
  assert.doesNotMatch(response.body, /CRM <script>/, "the app name must be escaped");
  assert.doesNotMatch(response.body, /Tải APK trực tiếp/, "nothing to download without a build");

  const nonce = /script-src 'nonce-([^']+)'/.exec(
    String(response.headers["content-security-policy"]),
  )?.[1];
  assert.ok(nonce);
  assert.ok(response.body.includes(`<script nonce="${nonce}">`));
});

test("open page without an app only opens MyTestflight", async (t) => {
  const { app } = await createHarness(t);
  const response = await app.inject("/open");
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /href="testflight:\/\/"/);
});

test("open page rejects unknown and malformed app ids", async (t) => {
  const { app } = await createHarness(t);
  assert.equal((await app.inject("/open/apps/missing")).json().error.code, "app_not_found");
  assert.equal((await app.inject("/open/apps/..%2Fx")).statusCode, 400);
});
