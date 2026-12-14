import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { degrees, PDFDocument, rgb } from "pdf-lib";

export async function checkDrawing(app, page, folder, shots, captureDownload) {
  const pdf = await PDFDocument.create();
  const sheet = pdf.addPage([320, 480]);
  sheet.setRotation(degrees(90));
  sheet.drawRectangle({ width: 320, height: 480, color: rgb(0.88, 0.88, 0.88) });
  sheet.drawText("Still searchable", { x: 115, y: 285, size: 8 });
  const bytes = Array.from(await pdf.save());
  const open = async () => {
    await app.evaluate(({ BrowserWindow }, data) => BrowserWindow.getAllWindows()[0].webContents.send(
      "folio:open-file", { name: "Drawing tools.pdf", data: Buffer.from(data) }), bytes);
    await page.window.waitForFunction(() => document.title.startsWith("Drawing tools.pdf"));
    await page.locator(".page .canvasWrapper canvas").first().waitFor();
  };
  await open();
  // The first stroke used to intercept the entire page in PDF dark mode.
  if (!await page.locator(".app[data-night]").count()) {
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "PDF dark mode" }).click();
  }
  await page.getByRole("button", { name: "Highlight", exact: true }).click();
  const mint = page.getByRole("radio", { name: "Mint" });
  await mint.click();
  assert.equal(await mint.getAttribute("aria-checked"), "true");
  await page.screenshot({ path: path.join(shots, "lighter-highlights.png") });
  await page.getByTitle("Zoom", { exact: true }).click();
  await page.getByRole("menuitem", { name: "Fit page", exact: true }).click();
  await page.getByTitle("Draw (D)").click();
  const layer = page.locator('.page .annotationEditorLayer.inkEditing[data-main-rotation="90"]');
  const tool = page.getByRole("combobox", { name: "Drawing tool", exact: true });
  const undo = page.getByTitle(/Undo \(/);
  const drag = async (x, y, endX, endY) => {
    // Fit page can rebuild the ink layer. Wait for a stable hit target before starting the stroke.
    await layer.waitFor();
    await layer.hover({ trial: true, position: { x: 35, y: 35 } });
    const b = await layer.boundingBox();
    await page.mouse.move(b.x + x * b.width, b.y + y * b.height);
    const pen = await tool.inputValue() === "Pen";
    await page.mouse.down();
    if (pen) assert.ok(await layer.evaluate(el => el.classList.contains("drawing")), "pen stroke did not start");
    if (endX !== undefined) await page.mouse.move(b.x + endX * b.width, b.y + endY * b.height, { steps: 5 });
    await page.mouse.up();
  };
  const paths = count => page.waitForFunction(n => [...document.querySelectorAll(".page svg.draw path")]
    .reduce((total, p) => total + (p.getAttribute("d")?.match(/M/g)?.length ?? 0), 0) === n, count);
  await tool.selectOption("Pen");
  await page.getByRole("radio", { name: "Blue" }).click();
  await drag(0.2, 0.36, 0.45, 0.36);
  await paths(1);
  await drag(0.2, 0.60, 0.45, 0.60);
  await tool.selectOption("Eraser");
  await paths(2);
  await drag(0.3, 0.36);
  await paths(1);
  await page.screenshot({ path: path.join(shots, "erase-stroke.png") });
  await undo.click();
  await paths(2);
  await drag(0.32, 0.29, 0.32, 0.68);
  await paths(0);
  await undo.click();
  await paths(2);
  await drag(0.3, 0.36);
  await paths(1);

  await tool.selectOption("Rectangle");
  const fill = page.getByRole("combobox", { name: "Fill" });
  assert.equal(await fill.inputValue(), "none");
  await fill.selectOption("ink");
  await page.getByText(/Fills only cover content/).waitFor();
  await drag(0.54, 0.30, 0.8, 0.48);
  await paths(2);
  await tool.selectOption("Oval");
  await fill.selectOption("white");
  await drag(0.54, 0.55, 0.8, 0.73);
  await paths(3);
  await page.screenshot({ path: path.join(shots, "filled-shapes.png") });
  await tool.selectOption("Eraser");
  await drag(0.66, 0.26, 0.66, 0.76);
  await paths(3);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Close Drawing tools.pdf", exact: true }).click();
  await page.getByRole("tab", { name: "Drawing tools.pdf", exact: true }).waitFor({ state: "detached" });
  await open();
  await paths(3);
  assert.equal(await page.locator('.page svg.draw[fill]:not([fill="none"])').count(), 2);
  const file = path.join(folder, "drawing-tools.pdf");
  await captureDownload(app, file);
  await page.keyboard.press("ControlOrMeta+s");
  assert.equal(await app.evaluate(() => globalThis.folioReordered), "completed");
  const result = await page.evaluate(async data => {
    const task = pdfjsLib.getDocument({ data: Uint8Array.from(data) });
    try {
      const p = await (await task.promise).getPage(1);
      const viewport = p.getViewport({ scale: 1 });
      const canvas = Object.assign(document.createElement("canvas"), { width: viewport.width, height: viewport.height });
      const ctx = canvas.getContext("2d");
      await p.render({ canvas, viewport }).promise;
      const pixel = (x, y) => [...ctx.getImageData(x * canvas.width, y * canvas.height, 1, 1).data].slice(0, 3);
      return {
        ink: (await p.getAnnotations()).filter(a => a.subtype === "Ink").flatMap(a => a.inkLists).length,
        rectangle: pixel(0.67, 0.39), oval: pixel(0.67, 0.64), corner: pixel(0.55, 0.56),
        text: (await p.getTextContent()).items.map(i => i.str).join(" "),
      };
    } finally { await task.destroy(); }
  }, Array.from(readFileSync(file)));
  assert.equal(result.ink, 1);
  // The PDF color writer stores each channel to two decimal places.
  assert.ok(result.rectangle.every((v, i) => Math.abs(v - [47, 111, 237][i]) <= 2), JSON.stringify(result));
  assert.deepEqual(result.oval, [255, 255, 255]);
  assert.ok(result.corner.every(c => c > 220 && c < 230));
  assert.match(result.text, /Still searchable/);
  console.log("ok  light highlighter presets, rotated-page erasing and undo, reopened drawings and PDF fill colors");
}
