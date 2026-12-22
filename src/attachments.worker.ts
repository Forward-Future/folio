import { AttachmentError, attachmentBytes, pageAttachments, type AttachmentRequest } from "./attachments";

self.onmessage = async ({ data }: MessageEvent<{ source: Uint8Array } & AttachmentRequest>) => {
  try {
    const result = "pages" in data ? await pageAttachments(data.source, data.pages, data.limit)
      : await attachmentBytes(data.source, data.id, { name: data.name, locator: data.locator });
    self.postMessage({ result });
  } catch (error) {
    // Only a message written for the reader goes back; anything else gets the reader's general one.
    self.postMessage({ error: error instanceof AttachmentError ? error.message : null });
  }
};
