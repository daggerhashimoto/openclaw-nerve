import { lazy, Suspense } from 'react';
import type { ChatMsg } from '../types';

const InlineChart = lazy(() => import('@/features/charts/InlineChart'));

/** The charts a message drew. */
export function Charts({ charts }: { charts: ChatMsg['charts'] }) {
  return charts?.map((chart, i) => (
    <Suspense key={i} fallback={<div data-loading-reply="" className="type-small">Loading chart</div>}>
      <InlineChart chart={chart} />
    </Suspense>
  ));
}
