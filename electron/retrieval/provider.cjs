const path = require('node:path');
function normalized(values, dimension) {
  if (values.length !== dimension || !values.every(Number.isFinite)) throw new Error('Invalid embedding dimensions or values.');
  const norm = Math.hypot(...values);
  if (!norm) throw new Error('Empty embedding.');
  return Float32Array.from(values, value => value / norm);
}
function format(model, text, query) { return (query ? model.queryPrefix : model.documentPrefix) + text; }

class LocalOnnxEmbeddingProvider {
  id = 'local-onnx';
  async load(model, directory, threads = 2) {
    await this.dispose();
    // Importing this module alone must never initialize an AI runtime.
    const { pipeline, env, AutoModel, AutoTokenizer } = await import('@huggingface/transformers');
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.useBrowserCache = false;
    env.useFSCache = false;
    this.model = model;
    const location = path.join(directory, model.id);
    const options = {
      local_files_only: true, dtype: model.dtype, device: 'cpu',
      use_external_data_format: model.externalData,
      session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
    };
    if (model.output) {
      this.runtime = await AutoModel.from_pretrained(location, options);
      const tokenizer = await AutoTokenizer.from_pretrained(location, { local_files_only: true });
      this.pipeline = { tokenizer, dispose: () => this.runtime.dispose() };
    } else this.pipeline = await pipeline('feature-extraction', location, options);
  }
  async embed(text, query, signal) {
    signal?.throwIfAborted();
    const input = format(this.model, text, query);
    const tokens = await this.pipeline.tokenizer(input, { truncation: false });
    if (tokens.input_ids.size > this.model.maxTokens) {
      // Shared chunks never depend on the selected model. Split overlong model inputs
      // with its real tokenizer, then average normalized pieces rather than truncating.
      if (text.length < 2) throw new Error('Model prompt exceeds its token limit.');
      let middle = Math.floor(text.length / 2);
      const boundary = text.lastIndexOf(' ', middle);
      if (boundary > text.length / 4) middle = boundary;
      const a = await this.embed(text.slice(0, middle), query, signal);
      const b = await this.embed(text.slice(middle), query, signal);
      return normalized(a.map((v, i) => v + b[i]), this.model.dimension);
    }
    const result = this.model.output ? (await this.runtime(tokens))[this.model.output] : await this.pipeline(input, { pooling: this.model.pooling, normalize: this.model.normalize, truncation: true, max_length: this.model.maxTokens });
    signal?.throwIfAborted();
    return normalized(result.data, this.model.dimension);
  }
  async embedDocuments(texts, signal) {
    const result = [];
    for (const text of texts) result.push(await this.embed(text, false, signal));
    return result;
  }
  embedQuery(query, signal) { return this.embed(query, true, signal); }
  async dispose() { if (this.pipeline) await this.pipeline.dispose(); else if (this.runtime) await this.runtime.dispose(); this.pipeline = null; this.runtime = null; }
}
module.exports = { LocalOnnxEmbeddingProvider, normalized, format };
