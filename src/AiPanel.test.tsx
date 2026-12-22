// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PDFDocumentProxy } from "./pdf";

const copied: string[] = [];
vi.mock("./clipboard", () => ({ copyText: vi.fn(async (text: string) => { copied.push(text); return true; }) }));
vi.mock("./recent", () => ({ getAiHistory: vi.fn(async () => ({ messages: [], generation: 0 })), saveAiHistory: vi.fn(async () => {}) }));

import { AiPanel } from "./AiPanel";

function makePdf(pages: string[]) {
  return {
    numPages: pages.length,
    getPage: async (n: number) => ({
      streamTextContent: () => new ReadableStream({
        start(controller) {
          controller.enqueue({ items: [{ str: pages[n - 1], hasEOL: true }] });
          controller.close();
        },
      }),
    }),
  } as unknown as PDFDocumentProxy;
}

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const flush = () => act(async () => {
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
});

describe("AiPanel", () => {
  afterEach(() => {
    copied.length = 0;
    delete window.folioDesktop;
    localStorage.clear();
  });

  it("keeps drafts and in-flight responses isolated per mounted document and copies readable citations", async () => {
    const listeners = new Set<(event: AiEvent) => void>();
    const asks: { id: string }[] = [];
    const emit = (event: AiEvent) => act(() => { for (const fn of listeners) fn(event); });
    window.folioDesktop = {
      ai: {
        status: async () => ({
          chatgpt: { connected: true, email: "a@example.com", name: "A", welcomeSeen: true, encrypted: true },
          claude: { installed: false, loggedIn: false },
          gemini: { configured: false },
          openrouter: { configured: false },
          custom: { configured: false, baseUrl: "", hasKey: false },
        }),
        chatgptModels: async () => ({ ok: true, models: [{ id: "gpt-5", name: "GPT-5" }] }),
        ask: async (req: { id: string }) => { asks.push({ id: req.id }); return true; },
        cancel: async () => true,
        onEvent: (cb: (event: AiEvent) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      } as unknown as FolioAi,
    } as FolioDesktop;

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);
    const rootA = createRoot(hostA);
    const rootB = createRoot(hostB);
    const noop = () => {};
    try {
      await act(async () => {
        rootA.render(<AiPanel pdf={makePdf(["Page one", "Harbor ferry departs at dawn."])} docId="doc-a" revision="rev-a"
          persist={false} docName="A.pdf" context={null} onClearContext={noop} onGoToPage={noop} onSettings={noop} onClose={noop} />);
        rootB.render(<AiPanel pdf={makePdf(["Unrelated second PDF."])} docId="doc-b" revision="rev-b"
          persist={false} docName="B.pdf" context={null} onClearContext={noop} onGoToPage={noop} onSettings={noop} onClose={noop} />);
      });
      await flush();

      const inputA = hostA.querySelector("textarea")!;
      const inputB = hostB.querySelector("textarea")!;
      act(() => setTextarea(inputB, "Keep this draft in tab B"));
      act(() => setTextarea(inputA, "When does the ferry depart?"));
      await flush();
      await act(async () => {
        hostA.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });
      for (let i = 0; i < 20 && !asks.length; i++) await flush();
      expect(asks).toHaveLength(1);

      emit({ id: asks[0].id, type: "delta", text: "It departs at dawn [S1]. Keep [S99] and `[S1]`." });
      emit({ id: asks[0].id, type: "done" });
      await flush();

      expect(inputB.value).toBe("Keep this draft in tab B");
      expect(hostB.textContent).not.toContain("departs at dawn");
      expect(hostA.textContent).toContain("departs at dawn");

      await act(async () => {
        hostA.querySelector<HTMLButtonElement>(".copy-response")!.click();
      });
      expect(copied).toEqual(["It departs at dawn [S1 · p. 2]. Keep [S99] and `[S1]`."]);
    } finally {
      act(() => { rootA.unmount(); rootB.unmount(); });
      hostA.remove();
      hostB.remove();
    }
  });
});
