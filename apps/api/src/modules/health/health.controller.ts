import { Controller, Get, HttpCode, HttpStatus, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../../common/decorators/permissions.decorator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';

@Public()
@Controller('health')
export class HealthController {
  private readonly startedAt = Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // Liveness. Answers "is the process up", nothing more. Never checks Redis or
  // the database: a dependency outage must not get a healthy process restarted.
  @Get('healthz')
  @HttpCode(200)
  healthz(): { status: 'ok'; uptimeSeconds: number } {
    return { status: 'ok', uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000) };
  }

  // Readiness. Answers "can this instance serve traffic": 503 when the database
  // is down, or when Redis is down and REDIS_REQUIRED is on. Same body either way.
  // Railway runs this check at deploy time, so a wrong REDIS_URL fails the deploy
  // instead of going live.
  @Get('readyz')
  async readyz(
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ status: string; db: string; redis: string; version: string }> {
    const [db, redis] = await Promise.all([this.prisma.ping(), this.redis.ping()]);
    const ready = db && (redis || !this.redis.required);
    if (!ready) res.status(HttpStatus.SERVICE_UNAVAILABLE);
    return {
      status: ready ? 'ok' : 'degraded',
      db: db ? 'up' : 'down',
      redis: redis ? 'up' : 'down',
      version: process.env['RAILWAY_GIT_COMMIT_SHA']?.slice(0, 7) ?? 'dev',
    };
  }
}
