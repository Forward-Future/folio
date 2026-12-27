import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString, StandardFonts } from "pdf-lib";

// Every byte value, so a file that was decoded as text or cut short on its way to disk would differ.
const figures = Uint8Array.from({ length: 4096 }, (_, i) => (i * 7) % 256);
const notes = new TextEncoder().encode("Quarterly figures — see the spreadsheet.\n");

export async function attachmentsPdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([420, 300]).drawText("Report with attached files", { x: 32, y: 240, size: 20, font });
  await pdf.attach(figures, "figures.bin", { description: "Raw figures" });
  await pdf.attach(notes, "notes.txt");
  // No extension: the name offered when saving must not gain one guessed from the contents.
  await pdf.attach(notes, "README");
  // A script: Folio shows its full name and asks before saving it.
  await pdf.attach(notes, "Quarterly report.pdf.bat");
  return pdf.save();
}

/** A PDF to mark up, with one file Folio saves and one, packed twice over, that it has to refuse. */
async function refusingPdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([420, 300]);
  page.drawText("Before", { x: 32, y: 240, size: 20, font });
  page.drawText("After", { x: 32, y: 180, size: 20, font });
  await pdf.attach(notes, "notes.txt");
  // (pdf-lib writes an attachment into the document only when asked to, or on saving.)
  await pdf.flush();
  const files = pdf.catalog.lookup(PDFName.of("Names"), PDFDict).lookup(PDFName.of("EmbeddedFiles"), PDFDict).lookup(PDFName.of("Names"), PDFArray);
  const twice = pdf.context.register(pdf.context.stream(deflateSync(deflateSync(notes)), { Type: "EmbeddedFile", Filter: ["FlateDecode", "FlateDecode"] }));
  files.push(PDFString.of("twice.bin"));
  files.push(pdf.context.obj({ Type: "Filespec", F: PDFString.of("twice.bin"), EF: { F: twice } }));
  return pdf.save();
}

// Reused for page-only screenshots and mixed-source identity evidence.
export async function pageAttachmentsPdf({ documentFile = false } = {}) {
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(new Date("2026-12-22T00:00:00Z"));
  pdf.setModificationDate(new Date("2026-12-22T00:00:00Z"));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = Array.from({ length: 8 }, () => pdf.addPage([420, 300]));
  pages[0].drawText("Before", { x: 32, y: 240, size: 20, font });
  pages[0].drawText("After", { x: 32, y: 180, size: 20, font });
  const field = pdf.getForm().createTextField("Name");
  field.addToPage(pages[0], { x: 32, y: 100, width: 240, height: 24, font });
  const attach = (page, name, text, twice = false) => {
    const bytes = new TextEncoder().encode(text);
    const stream = pdf.context.register(pdf.context.stream(twice ? deflateSync(deflateSync(bytes)) : bytes,
      { Type: "EmbeddedFile", ...(twice ? { Filter: ["FlateDecode", "FlateDecode"] } : {}) }));
    const spec = pdf.context.register(pdf.context.obj({ Type: "Filespec", F: PDFString.of(name), EF: { F: stream } }));
    const annotation = pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "FileAttachment",
      Rect: [360, 240, 380, 260], FS: spec, F: 32 })); // NoView must still be discovered.
    page.node.addAnnot(annotation);
  };
  if (documentFile) await pdf.attach(new TextEncoder().encode("Original\n"), "notes.txt");
  attach(pages[1], "notes.txt", "Edits\n");
  attach(pages[1], "Quarterly report.pdf.bat", "Inert smoke fixture\n");
  attach(pages[1], "twice.bin", "Refused smoke fixture\n", true);
  attach(pages[7], "notes.txt", "Final\n");
  return pdf.save();
}

export async function checkAttachments(app, page, folder, shots) {
  const open = (name, bytes) => app.evaluate(({ BrowserWindow }, { name, bytes }) =>
    BrowserWindow.getAllWindows()[0].webContents.send("folio:open-file", { name, data: Buffer.from(bytes) }),
    { name, bytes: Array.from(bytes) });
  // Each document is closed while it is the selected one, so this works with or without a tab bar.
  const close = async name => {
    await page.keyboard.press("ControlOrMeta+w");
    await page.window.waitForFunction(name => !document.title.startsWith(name), name);
  };
  const toggle = page.getByRole("button", { name: /Toggle sidebar/ });
  const filesTab = page.getByRole("tab", { name: /^Files/ });

  const plain = await PDFDocument.create();
  plain.addPage([420, 300]);
  await open("No files.pdf", await plain.save());
  await page.window.waitForFunction(() => document.title.startsWith("No files.pdf"));
  if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
  await page.getByRole("tab", { name: "Pages", exact: true }).waitFor();
  const complete = () => page.locator('aside.sidebar[data-attachment-scan="complete"]').waitFor({ state: "attached" });
  await complete();
  assert.equal(await filesTab.count(), 0, "a PDF without attachments got a Files tab");
  await close("No files.pdf");

  await open("Report.pdf", await attachmentsPdf());
  await page.window.waitForFunction(() => document.title.startsWith("Report.pdf"));
  if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
  const sidebar = page.locator("aside.sidebar");
  await filesTab.waitFor();
  await sidebar.screenshot({ path: path.join(shots, "attachments-tab.png") });
  await filesTab.click();
  const list = sidebar.getByRole("list", { name: "Attached files" });
  assert.deepEqual(await list.locator(".attachment-name").allTextContents(), ["figures.bin", "notes.txt", "README", "Quarterly report.pdf.bat"]);
  assert.deepEqual(await list.locator(".attachment-description").allTextContents(), ["Raw figures"]);
  await sidebar.screenshot({ path: path.join(shots, "attachments-list.png") });

  const script = "Quarterly report.pdf.bat";
  const question = page.getByRole("dialog", { name: "Save this attached file?" });
  // A save that never starts would otherwise leave the run waiting for good.
  const within = (promise, what) => Promise.race([promise, new Promise((_resolve, reject) =>
    setTimeout(() => reject(new Error(`${what} didn't happen within 30 seconds`)), 30_000))]);
  await app.evaluate(({ session }) => {
    globalThis.folioAttachmentStray = 0;
    globalThis.folioAttachmentCount = () => { globalThis.folioAttachmentStray++; };
    session.defaultSession.on("will-download", globalThis.folioAttachmentCount);
  });
  await list.getByRole("button", { name: `Save ${script}`, exact: true }).click();
  assert.equal(await question.locator(".save-program-name").textContent(), script);
  await question.screenshot({ path: path.join(shots, "attachments-program.png") });
  // The question owns the keyboard: Cancel is what Enter would press, and the reader's shortcuts don't reach the page behind.
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
  const shape = () => page.locator('.page[data-page-number="1"]').evaluate(sheet => sheet.offsetWidth > sheet.offsetHeight);
  assert.equal(await shape(), true);
  await page.keyboard.press("r");
  await page.keyboard.press("ControlOrMeta+s");
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await shape(), true, "R turned the page behind the question about saving a file");
  await question.getByRole("button", { name: "Cancel" }).click();
  await question.waitFor({ state: "detached" });

  const saveAttached = async (button, name, expected, file) => {
    await app.evaluate(({ session }, file) => {
      globalThis.folioAttachmentSaved = new Promise(resolve => session.defaultSession.once("will-download", (_event, item) => {
        const suggested = item.getFilename();
        item.setSavePath(file);
        item.once("done", (_done, state) => resolve({ state, suggested }));
      }));
    }, file);
    await list.getByRole("button", { name: button, exact: true }).click();
    if (name === script) await question.getByRole("button", { name: "Save", exact: true }).click();
    assert.deepEqual(await within(app.evaluate(() => globalThis.folioAttachmentSaved), `saving ${name}`), { state: "completed", suggested: name });
    assert.ok(Buffer.from(expected).equals(readFileSync(file)), `${name} was not saved byte for byte`);
  };
  for (const [name, expected] of [["figures.bin", figures], ["notes.txt", notes], ["README", notes], [script, notes]])
    await saveAttached(`Save ${name}`, name, expected, path.join(folder, `saved-${name}`));
  // Only one file is read at a time, so a save that Cancel (or Ctrl+S behind the question) let through would have
  // come out among these four, or held them up.
  assert.equal(await app.evaluate(({ session }) => {
    session.defaultSession.off("will-download", globalThis.folioAttachmentCount);
    return globalThis.folioAttachmentStray;
  }), 4, "something was saved besides the four files asked for");
  await close("Report.pdf");

  // A file Folio can't save is refused, and the document, with the marks made before and after, carries on.
  await open("Marked.pdf", await refusingPdf());
  await page.window.waitForFunction(() => document.title.startsWith("Marked.pdf"));
  const sheet = page.locator('.page[data-page-number="1"]');
  const highlight = async (word, count) => {
    const line = sheet.locator(".textLayer").getByText(word, { exact: true }).first();
    await line.waitFor();
    await page.getByRole("button", { name: "Highlight", exact: true }).click();
    await page.keyboard.down("Shift");
    await line.evaluate(span => getSelection().setBaseAndExtent(span.firstChild, 0, span.firstChild, span.firstChild.length));
    await page.waitForFunction(word => getSelection().toString() === word, word);
    await page.keyboard.up("Shift");
    await page.waitForFunction(count => document.querySelectorAll('.page[data-page-number="1"] .highlightEditor').length === count, count);
    await page.getByRole("button", { name: "Done", exact: true }).click();
  };
  await highlight("Before", 1);
  await filesTab.click();
  await list.getByRole("button", { name: "Save twice.bin", exact: true }).click();
  await page.locator(".toast", { hasText: "This attachment is stored in a way Folio can't save." }).waitFor();
  await highlight("After", 2);
  const kept = path.join(folder, "saved-after-refusal.txt"), marked = path.join(folder, "marked.pdf");
  const download = file => app.evaluate(({ session }, file) => {
    globalThis.folioAttachmentSaved = new Promise(resolve => session.defaultSession.once("will-download", (_event, item) => {
      item.setSavePath(file);
      item.once("done", (_done, state) => resolve(state));
    }));
  }, file);
  await download(kept);
  await list.getByRole("button", { name: "Save notes.txt", exact: true }).click();
  assert.equal(await within(app.evaluate(() => globalThis.folioAttachmentSaved), "saving notes.txt after a refusal"), "completed");
  assert.ok(Buffer.from(notes).equals(readFileSync(kept)), "notes.txt was not saved byte for byte after another file was refused");
  await download(marked);
  await page.keyboard.press("ControlOrMeta+s");
  assert.equal(await within(app.evaluate(() => globalThis.folioAttachmentSaved), "saving the marked PDF"), "completed");
  const copy = await PDFDocument.load(readFileSync(marked));
  const marks = copy.getPage(0).node.Annots()?.asArray().map(mark => copy.context.lookup(mark, PDFDict).get(PDFName.of("Subtype")).toString());
  assert.deepEqual(marks, ["/Highlight", "/Highlight"], "the marks made before and after the refused save weren't both in the saved PDF");
  await close("Marked.pdf");

  await open("Page-only files.pdf", await pageAttachmentsPdf());
  await page.window.waitForFunction(() => document.title.startsWith("Page-only files.pdf"));
  if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
  await complete();
  await filesTab.click();
  assert.equal(await page.getByLabel("Page number", { exact: true }).inputValue(), "1");
  await list.getByText("Page 2", { exact: true }).first().waitFor();
  await sidebar.screenshot({ path: path.join(shots, "attachments-page-list.png") });
  await close("Page-only files.pdf");

  // The native picker is intercepted; the download, filename and bytes still use the desktop path.
  await open("Page files.pdf", await pageAttachmentsPdf({ documentFile: true }));
  await page.window.waitForFunction(() => document.title.startsWith("Page files.pdf"));
  if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
  await complete();
  await filesTab.click();
  assert.deepEqual(await list.locator(".attachment-name").allTextContents(),
    ["notes.txt", "notes.txt", script, "twice.bin", "notes.txt"]);
  await list.getByText("Page 2", { exact: true }).first().waitFor();
  await list.getByText("Page 8", { exact: true }).waitFor();
  const field = sheet.locator(".textWidgetAnnotation input");
  const value = "A filled field";
  await field.fill(value);
  const unchanged = async () => {
    assert.equal(await page.getByLabel("Page number", { exact: true }).inputValue(), "1");
    assert.equal(await field.inputValue(), value);
  };
  await highlight("Before", 1);
  await unchanged();
  await app.evaluate(({ session }) => session.defaultSession.on("will-download", globalThis.folioAttachmentCount));
  const countBefore = await app.evaluate(() => globalThis.folioAttachmentStray);
  await list.getByRole("button", { name: `Save ${script} from page 2`, exact: true }).click();
  await question.getByRole("button", { name: "Cancel" }).click();
  await question.waitFor({ state: "detached" });
  await unchanged();
  assert.equal(await app.evaluate(() => globalThis.folioAttachmentStray), countBefore, "cancelling a page file started a download");
  await list.getByRole("button", { name: "Save twice.bin from page 2", exact: true }).click();
  await page.locator(".toast", { hasText: "This attachment is stored in a way Folio can't save." }).waitFor();
  await unchanged();
  for (const [button, name, text] of [
    ["Save notes.txt", "notes.txt", "Original\n"],
    ["Save notes.txt from page 2", "notes.txt", "Edits\n"],
    ["Save notes.txt from page 8", "notes.txt", "Final\n"],
    [`Save ${script} from page 2`, script, "Inert smoke fixture\n"],
  ]) {
    const file = path.join(folder, `page-file-${text.trim().split(" ")[0]}`);
    await saveAttached(button, name, Buffer.from(text), file);
    await unchanged();
  }
  assert.equal(await app.evaluate(({ session }) => {
    session.defaultSession.off("will-download", globalThis.folioAttachmentCount);
    return globalThis.folioAttachmentStray;
  }), countBefore + 4, "unexpected download count after page file saves");
  await highlight("After", 2);
  await unchanged();
  const pageMarked = path.join(folder, "page-marked.pdf");
  await download(pageMarked);
  await page.keyboard.press("ControlOrMeta+s");
  assert.equal(await within(app.evaluate(() => globalThis.folioAttachmentSaved), "saving the marked form"), "completed");
  const formCopy = await PDFDocument.load(readFileSync(pageMarked));
  const subtypes = formCopy.getPage(0).node.Annots().asArray().map(mark => formCopy.context.lookup(mark, PDFDict).get(PDFName.of("Subtype")).toString());
  assert.equal(subtypes.filter(type => type === "/Highlight").length, 2);
  assert.equal(subtypes.filter(type => type === "/Widget").length, 1);
  assert.equal(formCopy.getForm().getTextField("Name").getText(), value);

  // Switching tabs hides and restores the active reader’s files.
  const documents = page.getByRole("tablist", { name: "Open documents" });
  await open("Empty switch.pdf", await plain.save());
  await page.window.waitForFunction(() => document.title.startsWith("Empty switch.pdf"));
  await complete();
  assert.equal(await filesTab.count(), 0);
  await documents.getByRole("tab", { name: "Page files.pdf", exact: true }).click();
  await filesTab.click();
  assert.equal(await list.getByRole("button", { name: "Save notes.txt from page 2", exact: true }).count(), 1);
  await unchanged();
  await close("Page files.pdf");
  if (!(await page.window.title()).startsWith("Empty switch.pdf"))
    await documents.getByRole("tab", { name: "Empty switch.pdf", exact: true }).click();
  await close("Empty switch.pdf");
  await open("Reopened marked form.pdf", readFileSync(pageMarked));
  await page.window.waitForFunction(() => document.title.startsWith("Reopened marked form.pdf"));
  await field.waitFor();
  assert.equal(await field.inputValue(), value);
  await page.waitForFunction(() => document.querySelectorAll('.page[data-page-number="1"] .highlightAnnotation').length === 2);
  await close("Reopened marked form.pdf");
  console.log("ok  Files lists a PDF's attached files and saves each one byte for byte, asking first for one that could run; a refused file leaves the document and its marks as they were; a PDF without any has no Files tab");
}
