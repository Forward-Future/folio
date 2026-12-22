const MAX_EVIDENCE_SOURCES = 256;
const MAX_REQUEST_BYTES = 550_000;
const scopes = new Set(["selection", "targeted", "summary"]);
const coverages = new Set(["full", "sampled", "partial", "relevant"]);
const providers = new Set(["chatgpt", "claude", "openrouter", "custom", "agy", "gemini"]);
const keys = (obj, names) => obj && typeof obj === "object" && Object.keys(obj).length === names.length
  && names.every(name => Object.hasOwn(obj, name));
const dense = (value, limit) => Array.isArray(value) && value.length <= limit
  && Object.keys(value).length === value.length && Array.from(value.keys()).every(index => Object.hasOwn(value, index));

function validRequest(req) {
  if (!keys(req, ["id", "provider", "model", "document", "messages"]) || typeof req.id !== "string"
    || !/^[\w-]{1,99}$/.test(req.id) || !providers.has(req.provider) || typeof req.model !== "string"
    || req.model.length > (["agy", "gemini", "openrouter", "custom"].includes(req.provider) ? 256 : 99)) return false;
  const { document, messages } = req;
  if (!keys(document, ["name", "totalPages", "scope", "coverage", "evidence"]) || typeof document.name !== "string"
    || document.name.length > 512 || !scopes.has(document.scope) || !coverages.has(document.coverage)
    || !Number.isSafeInteger(document.totalPages) || document.totalPages < 1 || document.totalPages > 10_000
    || !dense(document.evidence, MAX_EVIDENCE_SOURCES)) return false;
  if (!document.evidence.every((source, index) => keys(source, ["id", "page", "text", "recognized"])
    && source.id === `S${index + 1}` && Number.isSafeInteger(source.page) && source.page > 0 && source.page <= document.totalPages
    && typeof source.text === "string" && source.text.length > 0 && source.text.length <= 2000
    && typeof source.recognized === "boolean")) return false;
  if (!dense(messages, 13) || !messages.length
    || !messages.every(message => keys(message, ["role", "content"]) && ["user", "assistant"].includes(message.role)
      && typeof message.content === "string" && message.content.length > 0 && message.content.length <= 12_000)
    || messages[0].role !== "user" || messages.at(-1).role !== "user" || messages.at(-1).content.length > 4000) return false;
  if (document.scope === "selection" && !document.evidence.length) return false;
  if (document.scope === "selection" && messages.length !== 1) return false;
  return Buffer.byteLength(JSON.stringify(req), "utf8") <= MAX_REQUEST_BYTES;
}

module.exports = { validRequest };
