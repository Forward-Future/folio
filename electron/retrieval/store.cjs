const { DatabaseSync } = require('node:sqlite');
const { EXTRACTION_VERSION, CHUNK_VERSION, chunks, normalize, ftsQuery, fuse } = require('./text.cjs');

class Store {
  constructor(filename) {
    this.db = new DatabaseSync(filename, { allowExtension: true });
    const extension = require('sqlite-vec').getLoadablePath().replace('app.asar' + require('node:path').sep, 'app.asar.unpacked' + require('node:path').sep);
    this.db.loadExtension(extension);
    this.db.enableLoadExtension(false);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (version > 2) { this.db.close(); throw new Error('Search index was created by a newer Folio.'); }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, name TEXT NOT NULL, total INTEGER NOT NULL, extraction INTEGER NOT NULL, chunking INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pages(document_id TEXT REFERENCES documents(id) ON DELETE CASCADE, number INTEGER, text TEXT NOT NULL, normalized TEXT NOT NULL, PRIMARY KEY(document_id, number));
      CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, document_id TEXT REFERENCES documents(id) ON DELETE CASCADE, page INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chunks_document ON chunks(document_id, page);
      CREATE INDEX IF NOT EXISTS chunks_embedding_order ON chunks(document_id, id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, content='chunks', content_rowid='id', tokenize="unicode61 tokenchars '_'");
      CREATE TRIGGER IF NOT EXISTS chunks_insert AFTER INSERT ON chunks BEGIN INSERT INTO chunks_fts(rowid,text) VALUES(new.id,new.text); END;
      CREATE TRIGGER IF NOT EXISTS chunks_delete AFTER DELETE ON chunks BEGIN INSERT INTO chunks_fts(chunks_fts,rowid,text) VALUES('delete',old.id,old.text); END;
      CREATE TABLE IF NOT EXISTS embedding_models(id TEXT PRIMARY KEY, dimension INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS embedding_indexes(document_id TEXT REFERENCES documents(id) ON DELETE CASCADE, model TEXT NOT NULL, last_chunk INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(document_id,model));
      CREATE TABLE IF NOT EXISTS indexing_jobs(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE, state TEXT NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_downloads(model TEXT PRIMARY KEY, state TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0);

    `);
    this.transaction(() => {
      if (!this.db.prepare('PRAGMA table_info(embedding_indexes)').all().some(column => column.name === 'last_chunk')) this.db.exec('ALTER TABLE embedding_indexes ADD COLUMN last_chunk INTEGER NOT NULL DEFAULT 0');
      this.db.exec('PRAGMA user_version=2');
    });
    this.db.prepare("UPDATE indexing_jobs SET state='paused' WHERE state='indexing'").run();
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  document(id, name, total) {
    this.transaction(() => {
      const old = this.db.prepare('SELECT * FROM documents WHERE id=?').get(id);
      if (old && (old.extraction !== EXTRACTION_VERSION || old.chunking !== CHUNK_VERSION)) {
        for (const row of this.db.prepare('SELECT id FROM chunks WHERE document_id=?').all(id)) {
          for (const model of this.db.prepare('SELECT id FROM embedding_models').all()) this.db.prepare(`DELETE FROM ${this.table(model.id)} WHERE rowid=?`).run(BigInt(row.id));
        }
        this.db.prepare('DELETE FROM documents WHERE id=?').run(id);
      }
      this.db.prepare('INSERT INTO documents VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name').run(id, name, total, EXTRACTION_VERSION, CHUNK_VERSION);
    });
  }
  page(id, number, text) {
    this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM pages WHERE document_id=? AND number=?').get(id, number)) return;
      this.db.prepare('INSERT INTO pages VALUES(?,?,?,?)').run(id, number, text, normalize(text));
      const insert = this.db.prepare('INSERT INTO chunks(document_id,page,start,end,text) VALUES(?,?,?,?,?)');
      for (const chunk of chunks(text)) insert.run(id, number, chunk.start, chunk.end, chunk.text);
    });
  }
  table(model) { return 'vec_' + require('node:crypto').createHash('sha256').update(model).digest('hex').slice(0, 24); }
  model(model) {
    const table = this.table(model.key);
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(embedding float[${model.dimension}], document_id text partition key)`);
    this.db.prepare('INSERT OR IGNORE INTO embedding_models VALUES(?,?)').run(model.key, model.dimension);
    return table;
  }
  missing(id, model, limit = 8) {
    const table = this.model(model);
    const checkpoint = this.db.prepare('SELECT last_chunk FROM embedding_indexes WHERE document_id=? AND model=?').get(id, model.key)?.last_chunk || 0;
    return this.db.prepare(`SELECT c.id,c.text FROM chunks c LEFT JOIN ${table} v ON v.rowid=c.id WHERE c.document_id=? AND c.id>? AND v.rowid IS NULL ORDER BY c.id LIMIT ?`).all(id, checkpoint, limit);
  }
  embeddings(id, model, rows, vectors) {
    const table = this.model(model);
    this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO ${table}(rowid,embedding,document_id) VALUES(?,?,?)`);
      rows.forEach((row, i) => insert.run(BigInt(row.id), vectors[i], id));
      this.db.prepare('INSERT INTO embedding_indexes(document_id,model,last_chunk) VALUES(?,?,?) ON CONFLICT(document_id,model) DO UPDATE SET last_chunk=excluded.last_chunk').run(id, model.key, Math.max(...rows.map(row => row.id)));
    });
  }
  status(id, model) {
    const document = this.db.prepare('SELECT * FROM documents WHERE id=?').get(id);
    const pages = this.db.prepare('SELECT count(*) AS n FROM pages WHERE document_id=?').get(id).n;
    const count = this.db.prepare('SELECT count(*) AS n FROM chunks WHERE document_id=?').get(id).n;
    const job = this.db.prepare('SELECT * FROM indexing_jobs WHERE document_id=?').get(id);
    let embedded = 0;
    if (model && this.db.prepare('SELECT 1 FROM embedding_models WHERE id=?').get(model.key)) {
      embedded = this.db.prepare(`SELECT count(*) AS n FROM ${this.table(model.key)} WHERE document_id=?`).get(id).n;
    }
    return { pages, needsExtraction: !document || document.extraction !== EXTRACTION_VERSION || document.chunking !== CHUNK_VERSION || pages < document.total, total: document?.total || 0, chunks: count, embedded, state: job?.state || 'unavailable', error: job?.error || '' };
  }
  job(id, state, error = '') {
    this.db.prepare('INSERT INTO indexing_jobs VALUES(?,?,?) ON CONFLICT(document_id) DO UPDATE SET state=excluded.state,error=excluded.error').run(id, state, error);
  }
  setting(key, value) {
    if (value !== undefined) this.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, JSON.stringify(value));
    return JSON.parse(this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || 'null');
  }
  search({ documentId, query, mode, limit = 20, scope = 'document', phrase = false }, model, vector) {
    const match = phrase ? `"${query.replaceAll('"', '""')}"` : ftsQuery(query);
    const candidates = Math.min(500, limit * 5);
    const lexical = !match || mode === 'semantic' ? [] : this.db.prepare(`SELECT c.id,c.document_id AS documentId,d.name,c.page,c.start,c.end,c.text,bm25(chunks_fts) AS rank
      FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.rowid JOIN documents d ON d.id=c.document_id
      WHERE chunks_fts MATCH ? ${scope === 'document' ? 'AND c.document_id=?' : ''} ORDER BY rank LIMIT ?`)
      .all(...[match, ...(scope === 'document' ? [documentId] : []), candidates]);
    // Literal identifiers and phrases take precedence over bag-of-words candidates.
    lexical.sort((a, b) => Number(b.text.toLowerCase().includes(query.toLowerCase())) - Number(a.text.toLowerCase().includes(query.toLowerCase())) || a.rank - b.rank);
    let semantic = [];
    if (vector) {
      const table = this.model(model);
      semantic = this.db.prepare(`SELECT c.id,c.document_id AS documentId,d.name,c.page,c.start,c.end,c.text,v.distance FROM
        (SELECT rowid,distance FROM ${table} WHERE embedding MATCH ? AND k=? ${scope === 'document' ? 'AND document_id=?' : ''}) v
        JOIN chunks c ON c.id=v.rowid JOIN documents d ON d.id=c.document_id ORDER BY v.distance`)
        .all(...[vector, BigInt(candidates), ...(scope === 'document' ? [documentId] : [])]);
    }
    const results = fuse(mode === 'exact' ? [lexical] : mode === 'semantic' ? [semantic] : [lexical, semantic], limit);
    if (mode === 'hybrid' && /^(?:0x[0-9a-f]+|[a-z0-9]*_[a-z0-9_]+)$/i.test(query)) results.sort((a, b) => Number(b.text.toLowerCase().includes(query.toLowerCase())) - Number(a.text.toLowerCase().includes(query.toLowerCase())) || b.score - a.score);
    return results;
  }
  close() { this.db.close(); }
}
module.exports = { Store };
