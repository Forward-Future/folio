import { useEffect, useState } from "react";
import type { EmbeddingModelConfig, SearchSettings } from "./retrieval";

export function EmbeddingModels() {
  const api = window.folioDesktop?.retrieval;
  const [models, setModels] = useState<EmbeddingModelConfig[]>([]);
  const [settings, setSettings] = useState<SearchSettings>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!api) return;
    let active = true, pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await api.catalog();
        if (active) { setModels(result.models); setSettings(result.settings); }
      } catch (error) { if (active) setError(String(error)); }
      finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1000);
    return () => { active = false; window.clearInterval(timer); };
  }, [api]);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await action(); const value = await api!.catalog(); setModels(value.models); setSettings(value.settings); }
    catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  };
  if (!api) return <p>Local semantic search is available in the desktop app.</p>;
  return <section className="settings-section embedding-models">
    <h3>Embedding Models</h3>
    <p className="settings-hint">Search runs on this device. Models download only when you choose Install. Indexes are kept when you switch or uninstall models.</p>
    {settings && <>
      <label><input type="checkbox" checked={settings.offline} disabled={busy} onChange={e => void run(() => api.configure({ ...settings, offline: e.target.checked }))} /> Offline mode (blocks model downloads)</label>
      <label>CPU threads <select aria-label="Search CPU threads" value={settings.threads} disabled={busy} onChange={e => void run(() => api.configure({ ...settings, threads: Number(e.target.value) }))}>
        {[1, 2, 4, 8].map(n => <option key={n}>{n}</option>)}
      </select></label>
      <label>Indexing batch size <select aria-label="Indexing batch size" value={settings.batchSize} disabled={busy} onChange={e => void run(() => api.configure({ ...settings, batchSize: Number(e.target.value) }))}>
        {[1, 2, 4, 8, 16].map(n => <option key={n}>{n}</option>)}
      </select></label>
    </>}
    {models.map(model => {
      const bytes = model.files.reduce((sum, file) => sum + file.bytes, 0);
      const downloading = model.state === "downloading" || model.state === "verifying";
      return <div className="embedding-model" key={model.id}>
        <strong>{model.name}</strong>
        <p>{model.description} {model.memoryHint} {model.languages.join(", ")} · {(bytes / 1048576).toFixed(1)} MB download · allow {(bytes * 2 / 1048576).toFixed(0)} MB disk plus indexes</p>
        <p><a href={`https://huggingface.co/${model.repo}/tree/${model.revision}`} target="_blank" rel="noreferrer">Source</a> · <a href={model.licenseUrl || `https://huggingface.co/${model.repo}`} target="_blank" rel="noreferrer">License: {model.license}</a></p>
        <span role="status">{model.enabled ? model.state : "Not yet validated"}</span>
        {downloading && <progress aria-label={`${model.name} download`} max={bytes} value={model.downloaded} />}
        {model.error && <p className="form-error">{model.error}</p>}
        {model.requiresLicenseAcceptance && model.state !== "ready" && <label><input type="checkbox" checked={!!accepted[model.id]} onChange={e => setAccepted({ ...accepted, [model.id]: e.target.checked })} /> I agree to the {model.name} license terms linked above</label>}
        <div className="embedding-actions">
          {model.enabled && (model.state === "ready" ? <>
            <button className="btn ghost" disabled={busy || settings?.activeModel === model.id} onClick={() => void run(() => api.configure({ ...settings!, activeModel: model.id }))}>{settings?.activeModel === model.id ? "Active model" : "Use model"}</button>
            <button className="btn ghost" disabled={busy} onClick={() => void run(() => api.uninstall(model.id))}>Uninstall</button>
          </> : downloading ? <button className="btn ghost" disabled={busy} onClick={() => void run(() => api.cancelDownload(model.id))}>Cancel download</button> :
            <button className="btn primary" disabled={busy || settings?.offline || (model.requiresLicenseAcceptance && !accepted[model.id])} onClick={() => void run(() => api.install(model.id, accepted[model.id]))}>{model.state === "paused" ? "Resume download" : model.state === "failed" ? "Retry install" : "Install"}</button>)}
        </div>
      </div>;
    })}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
