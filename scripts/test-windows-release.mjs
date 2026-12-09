import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { checkWindowsUpdate, signingOptions } from "./package-windows.mjs";

const publisher = 'CN="Example, Inc.", O="Example, Inc.", C=US';
const settings = {
  AZURE_TENANT_ID: "tenant", AZURE_CLIENT_ID: "client", AZURE_SUBSCRIPTION_ID: "subscription",
  AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net", AZURE_SIGNING_ACCOUNT: "account",
  AZURE_SIGNING_PROFILE: "profile", AZURE_SIGNING_PUBLISHER: publisher,
};

test("Windows signing never falls back to unsigned when enabled or partly configured", () => {
  assert.equal(signingOptions({}), null);
  assert.equal(signingOptions({ WINDOWS_SIGNING_REQUIRED: "false" }), null);
  assert.throws(() => signingOptions({ WINDOWS_SIGNING_REQUIRED: "typo" }), /true or false/);
  assert.throws(() => signingOptions({ WINDOWS_SIGNING_REQUIRED: "true" }), /Missing Windows signing/);
  for (const key of Object.keys(settings)) {
    assert.throws(() => signingOptions({ ...settings, [key]: "" }), new RegExp(key));
  }
  assert.throws(() => signingOptions({ ...settings, AZURE_SIGNING_PUBLISHER: "C=US" }), /full Windows subject/);
  const win = signingOptions(settings);
  assert.equal(win.forceCodeSigning, true);
  assert.deepEqual(win.signExts, [".dll", ".node"]);
  assert.equal(win.azureSignOptions.publisherName, publisher);
  assert.ok(!JSON.stringify(win).includes(settings.AZURE_SUBSCRIPTION_ID));
});

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-windows-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "win-unpacked/resources"), { recursive: true });
  return dir;
}

test("Windows updates require the final installer and the configured publisher", async t => {
  const dir = fixture(t);
  const write = (name, body) => writeFileSync(path.join(dir, name), body);
  const installer = "Folio-Setup.exe";
  const sha512 = createHash("sha512").update("signed").digest("base64");
  const file = { url: installer, size: 6, sha512 };
  const feed = { version: "1.2.3", files: [file], path: installer, sha512 };
  const config = { provider: "github", owner: "Forward-Future", repo: "folio-releases" };
  const setApp = options => write("win-unpacked/resources/app-update.yml", JSON.stringify({ ...config, ...options }));
  const check = () => checkWindowsUpdate(dir, feed.version, publisher);
  write(installer, "signed");
  const setBlocks = size => write(installer + ".blockmap", gzipSync(JSON.stringify({
    files: [{ offset: 0, sizes: [size], checksums: ["checksum"] }],
  })));
  setBlocks(6);
  write("latest.yml", JSON.stringify(feed));
  setApp({});
  await checkWindowsUpdate(dir, feed.version);
  await assert.rejects(check(), /publisher/);
  setApp({ publisherName: ["CN=Someone else"] });
  await assert.rejects(check(), /publisher/);
  setApp({ publisherName: [publisher] });
  await check();
  for (const change of [{ version: "1.2.2" }, { path: "Folio-Portable.exe" }, { sha512: "old" },
    { files: [{ ...file, sha512: "old" }] }, { files: [{ ...file, size: 7 }] }, { files: [file, file] }]) {
    write("latest.yml", JSON.stringify({ ...feed, ...change }));
    await assert.rejects(check());
  }
  write("latest.yml", JSON.stringify(feed));
  setBlocks(5);
  await assert.rejects(check(), /cover the installer/);
  setBlocks(6);
  write(installer, "edited");
  await assert.rejects(check());
});

test("Windows trusts the signed runner binary and rejects a different publisher or an unsigned library",
  { skip: process.platform !== "win32" }, t => {
    const dir = fixture(t);
    const subject = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
      "(Get-AuthenticodeSignature -LiteralPath $env:NODE_BINARY).SignerCertificate.Subject"],
    { encoding: "utf8", env: { ...process.env, NODE_BINARY: process.execPath } }).trim();
    assert.ok(subject);
    for (const file of ["Folio-Setup.exe", "Folio-Portable.exe", "win-unpacked/Folio.exe", "win-unpacked/resources/elevate.exe"]) {
      copyFileSync(process.execPath, path.join(dir, file));
    }
    const check = name => execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-File",
      "scripts/check-windows-signatures.ps1", dir], { stdio: "pipe", env: { ...process.env, AZURE_SIGNING_PUBLISHER: name } });
    check(subject);
    assert.throws(() => check("CN=Wrong"), /Unexpected publisher/);
    writeFileSync(path.join(dir, "win-unpacked/resources/unsigned.dll"), "unsigned");
    assert.throws(() => check(subject), /Invalid embedded signature/);
  });
