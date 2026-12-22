import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";

// Use only a synthetic PDF, key, and local responses. The production IPC, stream reader and citations run as usual.
export async function checkOpenRouter(app, page) {
  const pdf = await PDFDocument.create();
  const filler = Array(40).fill("Archival manifest: manuscript inventory, donations and ledgers.").join("\n");
  for (let i = 0; i < 170; i++) pdf.addPage([480, 520]).drawText(filler, { x: 24, y: 500, size: 8, lineHeight: 10 });
  assert.ok(filler.length * 170 > 400_000);
  pdf.addPage([480, 520]).drawText("The quasar relay shutdown code is CEDAR-74.", { x: 30, y: 435, size: 18 });
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save()).toString("base64");
  const second = await PDFDocument.create();
  second.addPage([480, 520]).drawText("Second document notes.", { x: 38, y: 435, size: 20 });
  const secondBytes = Buffer.from(await second.save()).toString("base64");
  await app.evaluate(({ webContents, net, safeStorage }, bytes) => {
    const target = webContents.getAllWebContents().find(c => c.getURL().startsWith("app://folio/"));
    const fetch = net.fetch;
    const methods = ["isAsyncEncryptionAvailable", "encryptStringAsync", "decryptStringAsync"];
    if (process.platform === "linux") methods.push("getSelectedStorageBackend");
    const original = Object.fromEntries(methods.map(name => [name, safeStorage[name]]));
    safeStorage.isAsyncEncryptionAvailable = async () => true;
    if (process.platform === "linux") safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
    safeStorage.encryptStringAsync = async value => Buffer.from(value).map(b => b ^ 128);
    safeStorage.decryptStringAsync = async bytes => ({ result: Buffer.from(bytes).map(b => b ^ 128).toString() });
    const state = globalThis.routerTest = { calls: [], cancelled: false, hold: false, release: null };
    net.fetch = async (url, options) => {
      if (!String(url).startsWith("https://openrouter.ai/")) return fetch.call(net, url, options);
      const endpoint = new URL(url).pathname;
      state.calls.push(endpoint);
      if (options.headers.Authorization !== "Bearer fixture-only-openrouter-key") return Response.json({ error: {} }, { status: 401 });
      if (endpoint === "/api/v1/key") return Response.json({ data: { label: "Test" } });
      if (endpoint === "/api/v1/models") return Response.json({ data: [
        { id: "sample/reader", name: "Sample Reader", context_length: 131072, architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
        { id: "sample/small", name: "Sample Small", context_length: 8192, architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
      ] });
      if (endpoint !== "/api/v1/chat/completions") throw new Error("Unexpected OpenRouter endpoint");
      state.request = JSON.parse(options.body);
      if (state.hold) return new Response(new ReadableStream({ start(controller) {
        options.signal.addEventListener("abort", () => { state.cancelled = true; controller.error(new Error("Stopped")); }, { once: true });
        state.release = text => {
          controller.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":${JSON.stringify(text)}},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`));
          controller.close();
          state.release = null;
        };
      } }));
      return new Response('data: {"choices":[{"delta":{"content":"The shutdown code is CEDAR-74 [S"}}]}\n\n'
        + 'data: {"choices":[{"delta":{"content":"1]. [S99] (p. 1)"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    };
    state.restore = () => { net.fetch = fetch; Object.assign(safeStorage, original); };
    target.send("folio:open-file", { name: "Field notes.pdf", data: Buffer.from(bytes, "base64") });
  }, bytes);
  try {
    await page.window.waitForFunction(() => document.title.startsWith("Field notes.pdf"));
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "Ask AI" });
    const provider = panel.getByRole("combobox", { name: "AI provider" });
    await provider.selectOption("openrouter");
    await panel.getByRole("button", { name: "Open Ask AI settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    assert.equal(await settings.getByRole("button", { name: "Ask AI", exact: true }).getAttribute("aria-current"), "page");
    assert.deepEqual(await app.evaluate(() => globalThis.routerTest.calls), []);
    await settings.getByLabel("API key", { exact: true }).fill("fixture-only-openrouter-key");
    await settings.getByRole("button", { name: "Verify and save" }).click();
    const filter = settings.getByRole("searchbox", { name: "Model" });
    await filter.fill("reader");
    await settings.getByRole("button", { name: /Sample Reader/ }).click();
    assert.deepEqual(await app.evaluate(() => globalThis.routerTest.calls), ["/api/v1/key", "/api/v1/models"]);
    await settings.getByRole("button", { name: "Close" }).click();
    await panel.getByRole("textbox").fill("What is the quasar relay shutdown code?");
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    const reference = panel.getByRole("button", { name: "[S1 · p. 171]" });
    await reference.waitFor({ timeout: 60_000 });
    await panel.getByText(/Searchable text was available on 171 of 172 pages/).waitFor();
    await reference.focus();
    await reference.press("Enter");
    await page.waitForFunction(() => document.querySelector('[aria-label="Page number"]').value === "171");
    assert.equal(await panel.getByRole("button", { name: /S99|p\. 1\)/ }).count(), 0);
    const request = await app.evaluate(() => globalThis.routerTest.request);
    assert.equal(request.model, "sample/reader");
    assert.deepEqual(JSON.parse(request.messages[1].content).document.evidence, [
      { id: "S1", page: 171, text: "The quasar relay shutdown code is CEDAR-74.", recognized: false },
    ]);
    assert.doesNotMatch(JSON.stringify(request), /Archival manifest/);
    assert.equal(JSON.parse(await page.window.evaluate(() => localStorage.getItem("folio:ai-model:openrouter:context"))).contextLength, 131072);
    // Copying expands verified [S1] tags to include readable page numbers without touching the system clipboard.
    await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.folioCopiedAi = text; }; });
    await panel.getByTitle("Copy response as Markdown").click();
    await panel.getByRole("button", { name: "Copied", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.folioCopiedAi), "The shutdown code is CEDAR-74 [S1 · p. 171]. [S99] (p. 1)");
    await page.evaluate(() => { delete navigator.clipboard.writeText; delete window.folioCopiedAi; });
    // Switching tabs keeps drafts intact and lets an in-progress reply finish in its own tab.
    await app.evaluate(() => { globalThis.routerTest.hold = true; });
    await panel.getByRole("textbox").fill("Continue");
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    for (let i = 0; i < 100 && !(await app.evaluate(() => !!globalThis.routerTest.release)); i++) await page.waitForTimeout(50);
    await app.evaluate(({ webContents }, data) => {
      webContents.getAllWebContents().find(c => c.getURL().startsWith("app://folio/"))
        .send("folio:open-file", { name: "Second note.pdf", data: Buffer.from(data, "base64") });
    }, secondBytes);
    await page.window.waitForFunction(() => document.title.startsWith("Second note.pdf"));
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    await panel.getByRole("textbox").fill("Draft kept for second note");
    await app.evaluate(() => globalThis.routerTest.release?.("Background reply ready."));
    await page.waitForTimeout(100);
    assert.equal(await panel.getByRole("textbox").inputValue(), "Draft kept for second note");
    assert.equal(await panel.getByText("Background reply ready.").count(), 0);
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("tab", { name: "Field notes.pdf" }).click();
    await page.window.waitForFunction(() => document.title.startsWith("Field notes.pdf"));
    await panel.getByText("Background reply ready.").waitFor();
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("tab", { name: "Second note.pdf" }).click();
    await page.window.waitForFunction(() => document.title.startsWith("Second note.pdf"));
    assert.equal(await panel.getByRole("textbox").inputValue(), "Draft kept for second note");
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("button", { name: "Close Second note.pdf" }).click();
    await page.window.waitForFunction(() => document.title.startsWith("Field notes.pdf"));
    await panel.getByRole("textbox").fill("Stop this reply");
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    for (let i = 0; i < 100 && !(await app.evaluate(() => globalThis.routerTest.calls.filter(c => c.endsWith("completions")).length === 3)); i++) await page.waitForTimeout(50);
    await panel.getByRole("button", { name: "Stop" }).click();
    await panel.getByRole("button", { name: "Send", exact: true }).waitFor();
    assert.ok(await app.evaluate(() => globalThis.routerTest.cancelled));
    await provider.selectOption("claude");
    await provider.selectOption("openrouter");
    await panel.getByText("What is the quasar relay shutdown code?").waitFor();
    await panel.getByRole("button", { name: "sample/reader", exact: true }).click();
    await settings.getByRole("button", { name: "Change model" }).click();
    await filter.fill("custom/private");
    await settings.getByRole("button", { name: "Use custom/private" }).click();
    await settings.getByRole("button", { name: "Manage key" }).click();
    await settings.getByRole("button", { name: "Remove saved key" }).click();
    await settings.getByLabel("API key", { exact: true }).waitFor();
    await settings.getByLabel("Ask AI provider").selectOption("chatgpt");
    await settings.getByRole("button", { name: "Close" }).click();
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("button", { name: "Close Field notes.pdf" }).click();
    console.log("ok  OpenRouter setup, models, streaming, citations, Stop, provider switching and key removal");
  } finally { await app.evaluate(() => { globalThis.routerTest.restore(); delete globalThis.routerTest; }); }
}
