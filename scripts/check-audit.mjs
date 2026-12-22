// Runs `npm audit --json` across all dependencies (including devDependencies, since the
// desktop runtime and bundled renderer libraries live there) and fails on any high or
// critical advisory except the narrow temporary exceptions listed below. Fails closed on
// audit errors, unexpected report formats, unexpected dependents, severity escalations,
// or expired exceptions.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BLOCKED_SEVERITIES = new Set(["high", "critical"]);

// Build-time macOS packaging only (not shipped inside Folio). app-builder-lib@26.18.0 and
// @electron/osx-sign@2.7.2 still depend on plist@3.x, while plist@5.0.1 is an ESM-only
// major change. Remove this once electron-builder ships with plist >= 5.0.1.
export const ALLOWED_ADVISORIES = new Map([
  ["https://github.com/advisories/GHSA-rwwr-mcmf-whxp", {
    package: "plist",
    severity: "high",
    allowedEffects: new Set([
      "@electron/osx-sign",
      "@electron/universal",
      "app-builder-lib",
      "dmg-builder",
      "electron-builder",
      "electron-builder-squirrel-windows",
    ]),
    expires: "2027-03-31",
  }],
]);

function transitiveEffects(vulnerabilities, start) {
  const seen = new Set();
  const queue = Array.isArray(vulnerabilities[start]?.effects) ? [...vulnerabilities[start].effects] : [];
  while (queue.length) {
    const next = queue.shift();
    if (typeof next !== "string") return null;
    if (seen.has(next)) continue;
    seen.add(next);
    const effects = vulnerabilities[next]?.effects;
    if (effects !== undefined && !Array.isArray(effects)) return null;
    if (effects) queue.push(...effects);
  }
  return seen;
}

export function evaluateAudit(report, { today = new Date().toISOString().slice(0, 10), allowed = ALLOWED_ADVISORIES } = {}) {
  if (!report || typeof report !== "object" || report.error || report.auditReportVersion !== 2
    || !report.vulnerabilities || typeof report.vulnerabilities !== "object" || Array.isArray(report.vulnerabilities)
    || !report.metadata?.vulnerabilities || typeof report.metadata.vulnerabilities !== "object") {
    return { ok: false, failures: ["npm audit did not return a valid v2 report."], ignored: [], unused: [] };
  }

  const vulnerabilities = report.vulnerabilities;
  const failures = [];
  const ignored = [];
  const matchedUrls = new Set();

  for (const [name, vuln] of Object.entries(vulnerabilities)) {
    if (!vuln || typeof vuln !== "object" || !Array.isArray(vuln.via)) {
      failures.push(`Malformed audit entry for ${name}.`);
      continue;
    }
    let hasBlockedAdvisory = false;
    let hasStringVia = false;
    for (const item of vuln.via) {
      if (typeof item === "string") {
        hasStringVia = true;
        if (!Object.hasOwn(vulnerabilities, item)) failures.push(`${name} references unknown audit entry ${item}.`);
        continue;
      }
      if (!item || typeof item !== "object") {
        failures.push(`Malformed advisory reference under ${name}.`);
        continue;
      }
      if (!BLOCKED_SEVERITIES.has(item.severity)) continue;
      hasBlockedAdvisory = true;
      const rule = typeof item.url === "string" ? allowed.get(item.url) : undefined;
      if (!rule) {
        failures.push(`${name}: ${item.severity} advisory ${item.url ?? item.title ?? "(unknown)"}`);
        continue;
      }
      matchedUrls.add(item.url);
      if (today > rule.expires) {
        failures.push(`${name}: temporary exception for ${item.url} expired on ${rule.expires}.`);
        continue;
      }
      if (name !== rule.package || vuln.isDirect === true || item.severity !== rule.severity) {
        failures.push(`${name}: advisory ${item.url} no longer matches its exception scope.`);
        continue;
      }
      const effects = transitiveEffects(vulnerabilities, name);
      const unexpected = effects ? [...effects].filter(dep => !rule.allowedEffects.has(dep)) : ["(malformed)"];
      if (!effects || unexpected.length) {
        failures.push(`${name}: advisory ${item.url} now affects unexpected packages: ${unexpected.join(", ")}.`);
        continue;
      }
      ignored.push(`${item.url} (${name}, build-time packaging only, expires ${rule.expires})`);
    }
    if (BLOCKED_SEVERITIES.has(vuln.severity) && !hasBlockedAdvisory && !hasStringVia) {
      failures.push(`${name}: ${vuln.severity} vulnerability without a traceable advisory.`);
    }
  }

  const unused = [...allowed.keys()].filter(url => !matchedUrls.has(url));
  return { ok: failures.length === 0, failures, ignored, unused };
}

function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--package-lock-only")) {
    console.error("Usage: node scripts/check-audit.mjs [--package-lock-only]");
    process.exit(1);
  }
  const npmArgs = ["audit", "--json", ...(args.includes("--package-lock-only") ? ["--package-lock-only"] : [])];
  const npmExec = process.env.npm_execpath;
  const result = npmExec
    ? spawnSync(process.execPath, [npmExec, ...npmArgs], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 })
    : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", npmArgs, {
        encoding: "utf8",
        maxBuffer: 20 * 1024 * 1024,
        shell: process.platform === "win32",
      });
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    console.error("npm audit failed to execute:", result.error?.message ?? `exit ${result.status}`);
    if (result.stderr) console.error(result.stderr.trim());
    process.exit(1);
  }
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    console.error("Could not parse npm audit JSON:", error.message);
    if (result.stderr) console.error(result.stderr.trim());
    process.exit(1);
  }
  const verdict = evaluateAudit(report);
  for (const note of verdict.ignored) console.log(`Ignoring allowlisted advisory: ${note}`);
  for (const url of verdict.unused) console.log(`Note: allowlisted advisory ${url} is no longer reported and can be removed.`);
  if (!verdict.ok) {
    console.error("Audit check failed:");
    for (const line of verdict.failures) console.error(`- ${line}`);
    process.exit(1);
  }
  console.log("ok  no unexpected high or critical advisories");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
