export const FEATURES = [
  'v1',
  'inbox',
  'distributions',
  'vault',
  'flows',
  'v2',
  'policies',
  'v1-receiver-claim',
  'hosted-submit',
] as const;

export type Feature = (typeof FEATURES)[number];

export const MAINNET_FORBIDDEN_FEATURES: readonly Feature[] = [
  'vault',
  'flows',
  'v2',
  'policies',
  'v1-receiver-claim',
  'hosted-submit',
];

export function parseFeatures(env: NodeJS.ProcessEnv = process.env): Set<Feature> {
  const raw = String(env['PROXY_FEATURES'] ?? '').trim();
  if (!raw) return new Set(FEATURES);
  const out = new Set<Feature>();
  for (const name of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!(FEATURES as readonly string[]).includes(name)) {
      throw new Error(`PROXY_FEATURES: unknown feature "${name}" (known: ${FEATURES.join(', ')})`);
    }
    out.add(name as Feature);
  }
  return out;
}

const RULES: Array<[RegExp, Feature]> = [
  [/^\/api\/v1\/escrow/, 'vault'],
  [/^\/api\/flows(\/|$)/, 'flows'],
  [/^\/api\/(streams|stream-requests)(\/|$)/, 'v2'],
  [/^\/api\/(policies|execution-logs)(\/|$)/, 'policies'],
  [/^\/api\/v1\/streams\/[^/]+\/(prepare|record)-(allocation|receiver-claim|claim)$/, 'v1-receiver-claim'],
  [/^\/api\/v1\/streams\/[^/]+\/(settle|accept)$/, 'hosted-submit'],
  [/^\/api\/v1\/received\/accept$/, 'hosted-submit'],
  [/^\/api\/v1\/streams(\/|$)/, 'v1'],
  [/^\/api\/v1\/received(\/|$)/, 'inbox'],
  [/^\/api\/distributions(\/|$)/, 'distributions'],
  [/^\/api\/batches(\/|$)/, 'distributions'],
];

export function featureForPath(path: string): Feature | null {
  for (const [pattern, feature] of RULES) if (pattern.test(path)) return feature;
  return null;
}

export function featureMap(enabled: Set<Feature>): Record<Feature, boolean> {
  return Object.fromEntries(FEATURES.map((f) => [f, enabled.has(f)])) as Record<Feature, boolean>;
}
