// Thin HTTP client over the core service — shared by the CLI and MCP server.
// No business logic here (clients are replaceable by design).

const BASE = process.env.SHORT_URL ?? 'http://127.0.0.1:4780';

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const res = await fetch(`${BASE}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json as { error?: string }).error ?? `HTTP ${res.status}`);
  return json;
}

/** Record one usage event per RESOLVED token (never the raw input text). */
export async function recordResolvedUsage(
  resolved: { token: string }[], sourceTool: string,
): Promise<void> {
  await Promise.all(resolved.map((t) => core.recordUsage(t.token, sourceTool).catch(() => {})));
}

export const core = {
  health: () => request('GET', '/api/health'),
  resolve: (code: string) => request('GET', `/api/resolve?code=${encodeURIComponent(code)}`),
  resolveText: (text: string) => request('POST', '/api/resolve', { text }),
  getEntry: (code: string) => request('GET', `/api/entry/${encodeURIComponent(code)}`),
  search: (q: string) => request('GET', `/api/search?q=${encodeURIComponent(q)}`),
  recordUsage: (code: string, sourceTool: string) => request('POST', '/api/usage', { code, source_tool: sourceTool }),
  listConflicts: (code: string) => request('GET', `/api/conflict?code=${encodeURIComponent(code)}`),
  getFamily: (root: string) => request('GET', `/api/family/${encodeURIComponent(root)}`),
  registry: (status?: string) => request('GET', `/api/registry${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  addEntry: (input: Record<string, unknown>) => request('POST', '/api/entry', input),
  // Lifecycle: the one mutation path for an existing entry. Every call names
  // its actor (approved_by); the note is optional; retire/restore/delete carry
  // the exact-code confirmation and edit the version it was written against.
  lifecycle: (code: string, body: Record<string, unknown>) =>
    request('POST', `/api/entry/${encodeURIComponent(code)}/lifecycle`, body),
  deletionLog: (limit?: number) => request('GET', `/api/deletion-event${limit ? `?limit=${limit}` : ''}`),
  propose: (code: string, meaning: string) => request('POST', '/api/candidate/propose', { code, meaning }),
  advisory: (code: string, fields: { expansion?: string; definition?: string; semantics?: string } = {}) => {
    const p = new URLSearchParams({ code });
    for (const [k, v] of Object.entries(fields)) if (v) p.set(k, v);
    return request('GET', `/api/advisory?${p}`);
  },
  candidates: () => request('GET', '/api/candidate'),
  decideCandidate: (id: number, decision: string, decidedBy: string) =>
    request('POST', `/api/candidate/${id}/decide`, { decision, decided_by: decidedBy }),
  stat: () => request('GET', '/api/stat'),
  backup: () => request('POST', '/api/bkup'),
  exportRegistry: async (opts: { format?: string; portable?: boolean } = {}): Promise<string> => {
    // Raw artifact route — bypasses the JSON request helper, since the body is
    // markdown, CSV, HTML, or JSON bytes rather than an API envelope.
    //
    // Only parameters the caller actually supplied are put on the query string.
    // The route defaults on an ABSENT parameter and rejects a supplied-empty
    // one, so sending `?format=` for an unspecified format would turn a plain
    // `short export` into a 400.
    const p = new URLSearchParams();
    if (opts.format !== undefined) p.set('format', opts.format);
    if (opts.portable !== undefined) p.set('portable', opts.portable ? '1' : '0');
    const qs = p.toString();
    const res = await fetch(`${BASE}/api/export${qs ? `?${qs}` : ''}`);
    if (!res.ok) {
      // A rejected format or audience comes back as a JSON error body; surface
      // its message rather than a bare status code.
      const err = await res.json().catch(() => null) as { message?: string } | null;
      throw new Error(err?.message ?? `HTTP ${res.status}`);
    }
    return res.text();
  },
  generateView: () => request('POST', '/api/view/generate'),
  syncPeer: (peerDir?: string) => request('POST', '/api/sync', peerDir ? { peerDir } : {}),
  runCorpus: () => request('POST', '/api/corpus/run'),
  runBenchmark: (opts: { codes?: string[]; limit?: number; fixtures?: string }) => request('POST', '/api/benchmark/run', opts),
  runOptimiser: () => request('POST', '/api/optimiser/run'),
};
