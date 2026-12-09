import { _electron as electron } from "playwright-core";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { electronPath } from "./electron-path.mjs";
import { readerPage } from "./reader-page.mjs";
const root = path.resolve(import.meta.dirname, "..");
const shots = path.join(root, "release", "smoke-print"); mkdirSync(shots, { recursive: true });
const env = { ...process.env, FOLIO_TEST_USER_DATA: mkdtempSync(path.join(tmpdir(), "folio-print-test-")), FOLIO_TEST_HIDDEN: "1", FOLIO_TEST_REGION: "DE" };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({ executablePath: electronPath(env), args: [root, "--mute-audio"], env, timeout: 60000 });
try {
  assert.ok(await app.evaluate(({ app }) => app.commandLine.hasSwitch("mute-audio")));
  // Intercept every printing window before its handler can call print. No printer or native dialog is invoked.
  await app.evaluate(({ app }) => {
    globalThis.printCalls = []; globalThis.printPdf = null;
    app.on("browser-window-created", (_event, window) => {
      window.webContents.print = (options, callback) => {
        globalThis.printCalls.push(options);
        window.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true }).then(bytes => {
          globalThis.printPdf = bytes.toString("base64"); callback(false, "Print job canceled");
        }).catch(error => callback(false, error.message));
      };
    });
  });
  const page = readerPage(await app.firstWindow());
  const errors = []; page.on("pageerror", error => errors.push(String(error)));
  const printMenu = () => app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById("file-print");
    return item ? { label: item.label, accelerator: item.accelerator, enabled: item.enabled } : null;
  });
  if (process.platform === "darwin") {
    await page.getByRole("button", { name: /Try a sample/ }).waitFor({ timeout: 30000 });
    assert.deepEqual(await printMenu(), { label: "Print…", accelerator: "CommandOrControl+P", enabled: false });
  }
  await page.getByRole("button", { name: /Try a sample/ }).click();
  await page.locator(".textLayer span:not(.markedContent)").first().waitFor({ timeout: 30000 });
  if (process.platform === "darwin") {
    assert.equal((await printMenu())?.enabled, true);
    await page.keyboard.press("ControlOrMeta+,");
    await page.getByRole("dialog", { name: "Settings" }).waitFor();
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById("file-print").click());
    await page.waitForTimeout(200);
    assert.equal(await page.getByRole("dialog", { name: "Print", exact: true }).count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Settings" }).waitFor({ state: "hidden" });
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById("file-print").click());
  } else {
    await page.keyboard.press("ControlOrMeta+p");
  }
  await page.getByRole("dialog", { name: "Print", exact: true }).waitFor();
  await page.getByRole("tab", { name: "Advanced" }).click();
  await page.getByRole("img", { name: "Preview of sheet 1" }).waitFor();
  await page.getByRole("dialog", { name: "Print", exact: true }).screenshot({ path: path.join(shots, "print-size.png") });
  await page.getByText("Paper and quality", { exact: true }).click();
  const paper = page.getByRole("combobox", { name: "Paper size", exact: true });
  assert.equal(await paper.inputValue(), "A4");
  await paper.selectOption("Letter");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("tab", { name: "Advanced" }).click();
  await page.getByText("Paper and quality", { exact: true }).click();
  assert.equal(await paper.inputValue(), "Letter", "The selected paper should survive reopening the dialog");
  await page.getByText("Printer and copies", { exact: true }).click();
  await page.getByLabel("Pages to print", { exact: true }).selectOption("range");
  await page.getByRole("textbox", { name: "Page range" }).fill("0");
  await page.getByRole("alert").filter({ hasText: /Pages must/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Continue to print…" }).isDisabled(), true);
  await page.getByRole("textbox", { name: "Page range" }).fill("1-3");
  await page.getByRole("textbox", { name: "Page range" }).press("ControlOrMeta+a");
  assert.deepEqual(await page.getByRole("textbox", { name: "Page range" }).evaluate(el => [el.selectionStart, el.selectionEnd]), [0, 3]);
  await page.getByRole("button", { name: "Pages per sheet", exact: true }).click();
  await page.getByLabel("Pages per sheet").selectOption("2");
  await page.getByRole("checkbox", { name: "Print in grayscale" }).check();
  await page.getByRole("checkbox", { name: /Save ink/ }).check();
  await page.getByLabel("Copies", { exact: true }).fill("2");
  await page.getByRole("img", { name: "Preview of sheet 1" }).waitFor();
  await page.getByRole("dialog", { name: "Print", exact: true }).screenshot({ path: path.join(shots, "print-multiple.png") });
  await page.getByRole("button", { name: "Continue to print…" }).click();
  await page.getByRole("status").filter({ hasText: "Printing cancelled." }).waitFor({ timeout: 60000 });
  const captured = await app.evaluate(() => ({ options: globalThis.printCalls[0], pdf: globalThis.printPdf }));
  assert.equal(captured.options.silent, false); assert.equal(captured.options.copies, 2); assert.equal(captured.options.landscape, true);
  assert.equal(captured.options.pagesPerSheet, 1);
  writeFileSync(path.join(shots, "multiple-output.pdf"), Buffer.from(captured.pdf, "base64"));
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const checkOutput = async (name, count, duplex) => {
    await page.getByRole("button", { name: "Continue to print…" }).click();
    await page.waitForFunction(() => document.querySelector(".print-status")?.textContent?.includes("Printing cancelled.") || document.querySelector(".print-dialog .form-error"), null, { timeout: 60000 });
    const problem = await page.locator(".print-dialog .form-error").allTextContents();
    assert.deepEqual(problem, [], `Print preparation failed: ${problem.join(" ")}`);
    const capture = await app.evaluate(() => ({ options: globalThis.printCalls.at(-1), pdf: globalThis.printPdf }));
    assert.equal(capture.options.silent, false); assert.equal(capture.options.duplexMode, duplex);
    writeFileSync(path.join(shots, name + "-output.pdf"), Buffer.from(capture.pdf, "base64"));
    const output = await getDocument({ data: new Uint8Array(Buffer.from(capture.pdf, "base64")), useSystemFonts: true }).promise;
    assert.equal(output.numPages, count);
    const dimensions = (await output.getPage(1)).view.map(Math.round);
    assert.deepEqual(dimensions, capture.options.landscape ? [0, 0, 792, 612] : [0, 0, 612, 792]);
    await output.loadingTask.destroy();
  };
  const pdf = await getDocument({ data: new Uint8Array(Buffer.from(captured.pdf, "base64")), useSystemFonts: true }).promise;
  assert.equal(pdf.numPages, 2);
  assert.deepEqual((await pdf.getPage(1)).view.map(Math.round), [0, 0, 792, 612]);
  await pdf.loadingTask.destroy();
  await page.getByRole("button", { name: "Booklet", exact: true }).click();
  await page.getByRole("img", { name: "Preview of sheet 1" }).waitFor();
  await page.getByRole("dialog", { name: "Print", exact: true }).screenshot({ path: path.join(shots, "print-booklet.png") });
  await checkOutput("booklet", 2, "shortEdge");
  await page.getByRole("radio", { name: "Portrait", exact: true }).check();
  await page.getByRole("img", { name: "Preview of sheet 1" }).waitFor();
  await checkOutput("booklet-portrait", 2, "longEdge");
  await page.getByRole("radio", { name: "Auto", exact: true }).check();
  await page.getByRole("button", { name: "Poster", exact: true }).click();
  await page.getByLabel("Print quality", { exact: true }).selectOption("300");
  assert.equal(await page.getByLabel("Print quality", { exact: true }).inputValue(), "300");
  await page.getByLabel("Print quality", { exact: true }).selectOption("600");
  await page.getByLabel("Tile scale (%)").fill("400");
  await page.getByRole("alert").filter({ hasText: /576 MiB/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Continue to print…" }).isDisabled(), true);
  await page.getByRole("textbox", { name: "Page range" }).fill("1");
  await page.getByLabel("Tile scale (%)").fill("150");
  await page.getByLabel("Poster overlap", { exact: true }).fill("0.25");
  await page.getByLabel("Overlap units", { exact: true }).selectOption("mm");
  assert.equal(await page.getByLabel("Poster overlap", { exact: true }).inputValue(), "6.35");
  await page.getByLabel("Overlap units", { exact: true }).selectOption("in");
  assert.equal(await page.getByLabel("Poster overlap", { exact: true }).inputValue(), "0.25");
  await page.getByLabel("Poster overlap", { exact: true }).fill("-1");
  await page.getByRole("alert").filter({ hasText: /Overlap must/ }).waitFor();
  await page.getByLabel("Poster overlap", { exact: true }).fill("0.25");
  await page.getByRole("img", { name: "Preview of sheet 1" }).waitFor();
  await page.getByRole("dialog", { name: "Print", exact: true }).screenshot({ path: path.join(shots, "print-poster.png") });
  await checkOutput("poster", 4, "simplex");
  assert.deepEqual(await app.evaluate(() => globalThis.printCalls.at(-1).dpi), { horizontal: 600, vertical: 600 });
  const callCount = await app.evaluate(() => globalThis.printCalls.length);
  // Hold the first encoding in flight so even a fast runner cancels before native handoff.
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      HTMLCanvasElement.prototype.toBlob = original;
      window.finishPrintEncoding = () => original.apply(this, args);
    };
  });
  await page.getByRole("button", { name: "Continue to print…" }).click();
  await page.waitForFunction(() => typeof window.finishPrintEncoding === "function");
  await page.getByRole("button", { name: "Cancel preparation", exact: true }).click();
  await page.evaluate(() => { window.finishPrintEncoding(); delete window.finishPrintEncoding; });
  await page.waitForFunction(() => !document.querySelector(".print-printer")?.disabled, null, { timeout: 30000 });
  assert.equal(await app.evaluate(() => globalThis.printCalls.length), callCount, "Cancelled preparation reached the print handoff");
  await page.getByRole("button", { name: "Next sheet", exact: true }).click();
  await page.getByRole("img", { name: "Preview of sheet 2" }).waitFor();
  await page.getByRole("dialog", { name: "Print", exact: true }).screenshot({ path: path.join(shots, "print-poster-tile-2.png") });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await page.getByRole("dialog", { name: "Print", exact: true }).count(), 0);
  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("img", { name: "Preview of page 1" }).waitFor();
  const continueButton = page.getByRole("button", { name: "Print…", exact: true });
  await continueButton.focus(); await page.keyboard.press("Tab");
  assert.equal(await page.getByRole("button", { name: "Close", exact: true }).evaluate(el => document.activeElement === el), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("dialog", { name: "Print", exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  console.log("ok print dialog, ranges, input shortcuts, DPI/overlap controls and limits, grayscale/toner, focus trap, cancellation during preparation, native handoff; Multiple: 2 sheets, Booklet: 2 sheets in both orientations with matching duplex, Poster: 4 tiles at 600 dpi; no print job sent");
} finally { await app.close(); }
