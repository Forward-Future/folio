import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAudit } from "./check-audit.mjs";

const PLIST_URL = "https://github.com/advisories/GHSA-rwwr-mcmf-whxp";
const plistReport = (overrides = {}) => ({
  auditReportVersion: 2,
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 2, critical: 0, total: 2 } },
  vulnerabilities: {
    plist: {
      severity: "high",
      isDirect: false,
      via: [{ url: PLIST_URL, severity: "high", name: "plist" }],
      effects: ["@electron/osx-sign", "app-builder-lib"],
      ...overrides.plist,
    },
    "@electron/osx-sign": { severity: "high", isDirect: false, via: ["plist"], effects: ["app-builder-lib"] },
    "app-builder-lib": { severity: "high", isDirect: false, via: ["plist", "@electron/osx-sign", "dmg-builder"], effects: ["dmg-builder"] },
    "dmg-builder": { severity: "moderate", isDirect: false, via: ["app-builder-lib"], effects: ["electron-builder", "app-builder-lib"] },
    "electron-builder": { severity: "moderate", isDirect: true, via: ["dmg-builder"], effects: [] },
    ...overrides.extra,
  },
});

test("allows only the documented build-time plist advisory before expiry", () => {
  const result = evaluateAudit(plistReport(), { today: "2026-12-22" });
  assert.equal(result.ok, true);
  assert.equal(result.ignored.length, 1);
  assert.deepEqual(result.unused, []);
});

test("rejects unrelated, escalated, direct, expanded-scope, expired, or malformed audit reports", () => {
  assert.equal(evaluateAudit(null).ok, false);
  assert.equal(evaluateAudit({ error: { code: "ENOTFOUND" } }).ok, false);
  assert.equal(evaluateAudit(plistReport(), { today: "2027-04-01" }).ok, false);
  assert.equal(evaluateAudit(plistReport({ plist: { isDirect: true } }), { today: "2026-12-22" }).ok, false);
  assert.equal(evaluateAudit(plistReport({
    plist: { via: [{ url: PLIST_URL, severity: "critical", name: "plist" }] },
  }), { today: "2026-12-22" }).ok, false);
  assert.equal(evaluateAudit(plistReport({
    plist: { effects: ["@electron/osx-sign", "mammoth"] },
    extra: { mammoth: { severity: "high", isDirect: true, via: ["plist"], effects: [] } },
  }), { today: "2026-12-22" }).ok, false);
  assert.equal(evaluateAudit(plistReport({
    extra: { parse5: { severity: "high", isDirect: false, via: [{ url: "https://github.com/advisories/GHSA-other", severity: "high" }], effects: [] } },
  }), { today: "2026-12-22" }).ok, false);
  assert.equal(evaluateAudit(plistReport({
    extra: { ghost: { severity: "high", isDirect: false, via: ["missing"], effects: [] } },
  }), { today: "2026-12-22" }).ok, false);
});
