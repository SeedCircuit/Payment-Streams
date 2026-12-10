import type { ReactNode } from 'react';
import { Navigate } from 'react-router';
import { useFeatures, type ProxyFeature } from '../../hooks/useFeatures.js';
import { NotFoundPage } from '../../pages/NotFoundPage.js';

export function FeatureGate({
  feature,
  fallbackTo,
  children,
}: {
  readonly feature: ProxyFeature;
  readonly fallbackTo?: string;
  readonly children: ReactNode;
}) {
  const { isEnabled } = useFeatures();
  if (isEnabled(feature)) return <>{children}</>;
  return fallbackTo ? <Navigate to={fallbackTo} replace /> : <NotFoundPage />;
}
