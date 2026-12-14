import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { load } from "js-yaml";
import { RELEASES_REPO } from "./check-release.mjs";

const settings = [
  "AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_SUBSCRIPTION_ID", "AZURE_SIGNING_ENDPOINT",
  "AZURE_SIGNING_ACCOUNT", "AZURE_SIGNING_PROFILE", "AZURE_SIGNING_PUBLISHER",
];

export function signingOptions(env) {
  // Allow the existing unsigned builds only until a publisher is enrolled.
  const required = env.WINDOWS_SIGNING_REQUIRED || "false";
  if (!["true", "false"].includes(required)) throw new Error("Set WINDOWS_SIGNING_REQUIRED to true or false.");
  if (required === "false" && !settings.some(key => env[key])) return null;
  const missing = settings.filter(key => !env[key]?.trim());
  if (missing.length) throw new Error(`Missing Windows signing settings: ${missing.join(", ")}`);
  if (!/(^|,\s*)CN=./.test(env.AZURE_SIGNING_PUBLISHER)) {
    throw new Error("Use the certificate's full Windows subject for AZURE_SIGNING_PUBLISHER.");
  }
  return {
    forceCodeSigning: true,
    signExts: [".dll", ".node"],
    azureSignOptions: {
      endpoint: env.AZURE_SIGNING_ENDPOINT,
      codeSigningAccountName: env.AZURE_SIGNING_ACCOUNT,
      certificateProfileName: env.AZURE_SIGNING_PROFILE,
      publisherName: env.AZURE_SIGNING_PUBLISHER,
    },
  };
}

export async function checkWindowsUpdate(dir, version, publisher) {
  const installer = "Folio-Setup.exe";
  const readYaml = file => load(readFileSync(path.join(dir, file), "utf8"));
  const feed = readYaml("latest.yml");
  const app = readYaml("win-unpacked/resources/app-update.yml");
  assert.equal(app.provider, "github");
  assert.equal(`${app.owner}/${app.repo}`, RELEASES_REPO);
  if (publisher) assert.deepEqual(app.publisherName, [publisher], "The updater must require the signing publisher");

  // Signing changes the installer bytes. Check both current and older updaters get the final file.
  const file = path.join(dir, installer);
  const hash = createHash("sha512");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  const digest = hash.digest("base64");
  assert.equal(feed.version, version);
  assert.equal(feed.files.length, 1);
  assert.equal(feed.files[0].url, installer);
  assert.equal(feed.files[0].size, statSync(file).size);
  assert.equal(feed.files[0].sha512, digest);
  assert.equal(feed.path, installer);
  assert.equal(feed.sha512, digest);
  const blocks = JSON.parse(gunzipSync(readFileSync(file + ".blockmap")));
  assert.equal(blocks.files.length, 1);
  const [{ offset, sizes, checksums }] = blocks.files;
  assert.equal(offset, 0);
  assert.equal(sizes.length, checksums.length);
  assert.equal(sizes.reduce((sum, size) => sum + size, 0), feed.files[0].size, "Update blocks do not cover the installer");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const win = signingOptions(process.env);
  const { build, Platform } = await import("electron-builder");
  if (!win) console.warn("::warning::Windows signing has not been configured. Building unsigned files.");
  await build({
    targets: Platform.WINDOWS.createTarget(["nsis", "portable"]),
    config: win ? { win } : {},
    publish: "never",
  });
  if (win) {
    execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", "scripts/check-windows-signatures.ps1"], { stdio: "inherit" });
  }
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  await checkWindowsUpdate("release", version, win?.azureSignOptions.publisherName);
}
