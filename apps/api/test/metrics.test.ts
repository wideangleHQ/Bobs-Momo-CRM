import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { jobsEnabled } from '../src/common/jobs/jobs-enabled';
import { MetricsModule, routePattern } from '../src/common/metrics/metrics.controller';
import { TimingWindow, percentile, webVitalTimings } from '../src/common/metrics/timing-window';

describe('TimingWindow', () => {
  test('p50, p95, max and bad counts per key, then resets', () => {
    const w = new TimingWindow('test', 'ms', 'errors');
    for (let i = 1; i <= 100; i++) w.record('GET /api/v1/x', i, i > 98);
    w.record('GET /api/v1/y', 5, false);
    const rows = w.drain();
    expect(rows[0]).toEqual({ key: 'GET /api/v1/x', count: 100, p50: 50, p95: 95, max: 100, bad: 2 });
    expect(rows[1]?.key).toBe('GET /api/v1/y');
    expect(w.drain()).toEqual([]);
  });

  test('keys are capped; overflow goes to "other"', () => {
    const w = new TimingWindow('test', 'ms', 'errors');
    for (let i = 0; i < 250; i++) w.record(`k${i}`, 1, false);
    const rows = w.drain();
    expect(rows.length).toBe(201);
    expect(rows.find((r) => r.key === 'other')?.count).toBe(50);
  });

  test('percentile of an empty list is 0', () => {
    expect(percentile([], 95)).toBe(0);
  });
});

describe('routePattern', () => {
  test('ids and numbers never become part of a key', () => {
    expect(routePattern('/employees/2b1c3d4e-1111-4222-8333-444455556666')).toBe('/employees/:id');
    expect(routePattern('/tasks/12/checklist?x=1')).toBe('/tasks/:n/checklist');
    expect(routePattern('dashboard')).toBe('/dashboard');
    expect(routePattern('/a<script>')).toBe('/ascript');
  });
});

describe('POST /metrics/web-vitals', () => {
  let app: INestApplication;
  let url = '';
  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [MetricsModule] }).compile();
    app = m.createNestApplication();
    await app.init();
    await app.listen(0);
    url = `${await app.getUrl()}/metrics/web-vitals`.replace('[::1]', '127.0.0.1');
    webVitalTimings.drain();
  });
  afterAll(async () => app?.close());

  const post = (body: unknown) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  test('a valid metric is accepted and aggregated by metric and route pattern', async () => {
    const r = await post({ name: 'INP', value: 180, rating: 'good', route: '/employees/2b1c3d4e-1111-4222-8333-444455556666', navigationType: 'navigate' });
    expect(r.status).toBe(204);
    expect(webVitalTimings.drain()[0]).toMatchObject({ key: 'INP /employees/:id', count: 1, p50: 180, bad: 0 });
  });

  test('anything else is refused: unknown metric, extra fields, absurd values', async () => {
    expect((await post({ name: 'FID', value: 1, rating: 'good', route: '/' })).status).toBe(400);
    expect((await post({ name: 'LCP', value: 1, rating: 'good', route: '/', userId: 'x' })).status).toBe(400);
    expect((await post({ name: 'LCP', value: -1, rating: 'good', route: '/' })).status).toBe(400);
    expect((await post({ name: 'CLS', value: 0.1, rating: 'great', route: '/' })).status).toBe(400);
  });
});

describe('jobsEnabled', () => {
  const run = (jobs: string | undefined, nodeEnv: string | undefined) => {
    const saved = { j: process.env['JOBS_ENABLED'], n: process.env['NODE_ENV'] };
    if (jobs === undefined) delete process.env['JOBS_ENABLED'];
    else process.env['JOBS_ENABLED'] = jobs;
    if (nodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = nodeEnv;
    try {
      return jobsEnabled();
    } finally {
      if (saved.j === undefined) delete process.env['JOBS_ENABLED'];
      else process.env['JOBS_ENABLED'] = saved.j;
      if (saved.n === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = saved.n;
    }
  };

  test('production and staging run jobs by default; development and an unset NODE_ENV do not', () => {
    expect(run(undefined, 'production')).toBe(true);
    expect(run(undefined, 'staging')).toBe(true);
    expect(run(undefined, 'development')).toBe(false);
    expect(run(undefined, undefined)).toBe(false);
  });

  test('an explicit JOBS_ENABLED always wins', () => {
    expect(run('false', 'production')).toBe(false);
    expect(run('true', 'development')).toBe(true);
  });
});
