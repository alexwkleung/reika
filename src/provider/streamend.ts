// Whether an endpoint has ever ended a stream the documented way — a `finish_reason` on a chunk, or
// `data: [DONE]` — in this process. Not every OpenAI-compatible server sends either on a healthy
// reply, and asking such a server again for every reply would double it; so a stream that merely
// ends only counts as cut off on an endpoint that has shown it knows how to end one. Keyed by
// endpoint like the degrade latches (provider/latches.ts): a fact about one server.
const seen = new Set<string>();

function endpointKey(endpoint: { baseURL: string; model: string }): string {
  return `${endpoint.baseURL.replace(/\/+$/, '')}\n${endpoint.model}`;
}

export function noteStreamEnd(endpoint: { baseURL: string; model: string }): void {
  seen.add(endpointKey(endpoint));
}

export function sendsStreamEnd(endpoint: { baseURL: string; model: string }): boolean {
  return seen.has(endpointKey(endpoint));
}

const warned = new Set<string>();

// True the first time an endpoint is asked about. A server that never sends a finish signal ends
// every healthy reply the same way, so the "may be cut off" line is worth reading only once.
export function firstUnterminatedReply(endpoint: { baseURL: string; model: string }): boolean {
  const key = endpointKey(endpoint);
  if (warned.has(key)) return false;
  warned.add(key);
  return true;
}

// Tests only.
export function resetStreamEnd(): void {
  seen.clear();
  warned.clear();
}
