import { useQuery } from '@tanstack/react-query';
import { safeProxyUrl, useConnectionStore } from '../store/connection.js';

export type ProxyFeature =
  | 'v1'
  | 'inbox'
  | 'distributions'
  | 'vault'
  | 'flows'
  | 'v2'
  | 'policies'
  | 'v1-receiver-claim'
  | 'hosted-submit';

type FeatureMap = Partial<Record<ProxyFeature, boolean>>;

export function useFeatures(): { readonly isEnabled: (f: ProxyFeature) => boolean; readonly loaded: boolean } {
  const { proxyUrl } = useConnectionStore();
  const { data, isSuccess } = useQuery<FeatureMap | null>({
    queryKey: ['proxy-features', proxyUrl],
    queryFn: async () => {
      const res = await fetch(`${safeProxyUrl(proxyUrl)}/api/health`);
      if (!res.ok) return null;
      const body = (await res.json()) as { features?: FeatureMap };
      return body.features ?? null;
    },
    staleTime: 5 * 60_000,
    retry: 1,
  });
  return {
    loaded: isSuccess,
    isEnabled: (f) => (data ? data[f] !== false : true),
  };
}
