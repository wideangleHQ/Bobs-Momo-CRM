import { Body, Controller, HttpCode, HttpStatus, Module, Post } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../decorators/permissions.decorator';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';
import { webVitalTimings } from './timing-window';

/**
 * Browser Web Vitals (INP, LCP, CLS), aggregated per metric and page route and
 * logged once a minute with the API's own timings. Public because a vital can
 * be reported before sign-in completes. It accepts nothing personal: a metric
 * name, a number, a rating, a route pattern and a navigation type. Memory is
 * bounded by TimingWindow, so a flood of reports cannot grow it.
 */
export const webVitalSchema = z
  .object({
    name: z.enum(['INP', 'LCP', 'CLS']),
    value: z.number().finite().min(0).max(600_000),
    rating: z.enum(['good', 'needs-improvement', 'poor']),
    route: z.string().max(120),
    navigationType: z.string().max(30).optional(),
  })
  .strict();
export type WebVitalDto = z.infer<typeof webVitalSchema>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** "/employees/2b1c…" becomes "/employees/:id". Query strings never arrive. */
export function routePattern(route: string): string {
  const path = route.split('?')[0] ?? '';
  const clean = path
    .replace(UUID, ':id')
    .split('/')
    .map((seg) => (/^\d+$/.test(seg) ? ':n' : seg.replace(/[^a-z0-9:_.-]/gi, '')))
    .join('/');
  return clean.startsWith('/') ? clean.slice(0, 80) : `/${clean.slice(0, 79)}`;
}

@Controller('metrics')
export class MetricsController {
  @Post('web-vitals')
  @Public()
  @HttpCode(HttpStatus.NO_CONTENT)
  webVital(@Body(new ZodValidationPipe(webVitalSchema)) dto: WebVitalDto): void {
    webVitalTimings.record(`${dto.name} ${routePattern(dto.route)}`, dto.value, dto.rating === 'poor');
  }
}

@Module({ controllers: [MetricsController] })
export class MetricsModule {}
