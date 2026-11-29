'use client';

import { useReportWebVitals } from 'next/web-vitals';

const ENDPOINT = `${process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1'}/metrics/web-vitals`;
const TRACKED = new Set(['INP', 'LCP', 'CLS']);

/**
 * Sends INP, LCP and CLS to the API, which logs a per-minute summary by page.
 * Nothing personal is sent: no user, token, outlet or query string, only the
 * metric, its rating and the page path (the API turns ids in it into ":id").
 * Fire-and-forget: a failed report never reaches the user.
 */
export function WebVitalsReporter() {
  useReportWebVitals((metric) => {
    if (!TRACKED.has(metric.name)) return;
    try {
      void fetch(ENDPOINT, {
        method: 'POST',
        keepalive: true,
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: metric.name,
          value: Math.round(metric.value * 1000) / 1000,
          rating: metric.rating,
          route: window.location.pathname,
          navigationType: metric.navigationType,
        }),
      }).catch(() => undefined);
    } catch {
      // Reporting is best effort.
    }
  });
  return null;
}
