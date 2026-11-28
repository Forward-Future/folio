/** Retrieval provenance is independent of embedding and future generation providers. */
export type SearchMode = "exact" | "semantic" | "hybrid";
export interface SearchRequest {
  documentId: string;
  query: string;
  mode: SearchMode;
  model?: string;
  limit: number;
  scope: "document";
  phrase?: boolean;
}
export interface SearchResult {
  id: number;
  documentId: string;
  name: string;
  page: number;
  start: number;
  end: number;
  text: string;
  /** Rank score, never a probability. */
  score: number;
}
export interface IndexStatus {
  pages: number;
  total: number;
  chunks: number;
  needsExtraction: boolean;
  embedded: number;
  state: string;
  error: string;
}
export interface EmbeddingModelConfig {
  id: string;
  key: string;
  name: string;
  repo: string;
  revision: string;
  dimension: number;
  maxTokens: number;
  pooling: string;
  normalize: boolean;
  dtype: string;
  queryPrefix: string;
  documentPrefix: string;
  languages: string[];
  devices: string[];
  description: string;
  memoryHint?: string;
  license: string;
  licenseUrl?: string;
  requiresLicenseAcceptance?: boolean;
  enabled: boolean;
  files: { name: string; bytes: number; sha256: string }[];
  state: string;
  downloaded: number;
  error?: string;
}
export interface EmbeddingProvider {
  readonly id: string;
  load(model: EmbeddingModelConfig, directory: string, threads?: number): Promise<void>;
  embedDocuments(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
  embedQuery(query: string, signal?: AbortSignal): Promise<Float32Array>;
  dispose(): Promise<void>;
}
export interface RetrievalService { search(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult[]> }
export interface GenerationRequest { query: string; passages: SearchResult[] }
export type GenerationEvent = { type: "delta"; text: string } | { type: "done" };
/** Future generation must obtain explicit consent before sending passages remotely. */
export interface LlmProvider {
  readonly id: string;
  generate(request: GenerationRequest, signal?: AbortSignal): AsyncIterable<GenerationEvent>;
}
export interface SearchSettings { activeModel: string; offline: boolean; threads: number; batchSize: number }
export interface RetrievalBridge {
  catalog(): Promise<{ models: EmbeddingModelConfig[]; settings: SearchSettings }>;
  configure(settings: SearchSettings): Promise<void>;
  install(model: string, acceptLicense?: boolean): Promise<void>;
  cancelDownload(model: string): Promise<void>;
  uninstall(model: string, acceptLicense?: boolean): Promise<void>;
  status(documentId: string, model?: string): Promise<IndexStatus>;
  index(request: { documentId: string; name: string; data?: Uint8Array; model?: string }): Promise<void>;
  pause(documentId: string): Promise<void>;
  cancelIndex(documentId: string): Promise<void>;
  search(request: SearchRequest & { id: string }): Promise<SearchResult[]>;
  cancel(id: string): Promise<void>;
}
