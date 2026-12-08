import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { pgConfig } from 'dbConfig';
import { JobModule } from './job/job.module';
import { ScheduleModule } from '@nestjs/schedule';
import { ScheduleService } from './Schedulers/schedule.service';
import { UserModule } from './user/user.module';
import { AuthModule } from './auth/auth.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TelegramModule } from './telegram/telegram.module';
import { SentJobsModule } from './sent-jobs/sent-jobs.module';
import { AiModule } from './ai/ai.module';
import { CvModule } from './cv/cv.module';
import { AiMatchedJobsModule } from './ai-matched-jobs/ai-matched-jobs.module';
import { ScrapersModule } from './scrapers/scrapers.module';
import { EmailModule } from './email/email.module';
import { SubscriptionModule } from './subscription/subscription.module';
import { ThrottlerModule } from '@nestjs/throttler';
import { BullModule } from '@nestjs/bullmq';
import { StatsModule } from './stats/stats.module';
import { LinkedinSearchModule } from './linkedin-search/linkedin-search.module';
import { HrModule } from './hr/hr.module';
import { FavoritesModule } from './favorites/favorites.module';
import { QuickApplyModule } from './quick-apply/quick-apply.module';
import { SearchModule } from './search/search.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        // Separate key namespace per environment: a local server on the shared Redis must
        // never pick up production jobs (it would send them with the dev bot's token).
        const prefix = configService.get<string>('QUEUE_PREFIX') || process.env.QUEUE_PREFIX || 'bull';
        // No job sets removeOnFail, so failed jobs used to pile up in Redis forever. Keep the
        // latest 200 (for a week) to debug with; jobs that set their own options are unaffected.
        const defaultJobOptions = { removeOnFail: { count: 200, age: 7 * 24 * 3600 } };
        const redisUrl =
          configService.get<string>('REDIS_URL') ||
          process.env.REDIS_URL ||
          configService.get<string>('REDIS_PUBLIC_URL') ||
          process.env.REDIS_PUBLIC_URL ||
          configService.get<string>('REDIS_PRIVATE_URL') ||
          process.env.REDIS_PRIVATE_URL;

        if (redisUrl) {
          try {
            const parsed = new URL(redisUrl);
            return {
              prefix,
              defaultJobOptions,
              connection: {
                host: parsed.hostname,
                port: Number(parsed.port) || 6379,
                username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
                password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
                tls: parsed.protocol === 'rediss:' ? {} : undefined,
                maxRetriesPerRequest: null,
                // Railway's private network can be IPv6-only; 0 lets DNS return either family.
                family: 0,
              },
            };
          } catch {
            return {
              prefix,
              defaultJobOptions,
              connection: {
                url: redisUrl,
                maxRetriesPerRequest: null,
                family: 0,
              },
            };
          }
        }

        return {
          prefix,
          defaultJobOptions,
          connection: {
            host: configService.get<string>('REDIS_HOST') || process.env.REDIS_HOST || 'localhost',
            port: Number(configService.get<number>('REDIS_PORT') || process.env.REDIS_PORT) || 6379,
            password: configService.get<string>('REDIS_PASSWORD') || process.env.REDIS_PASSWORD || undefined,
            maxRetriesPerRequest: null,
          },
        };
      },
    }),
    TypeOrmModule.forRoot({
      ...pgConfig,
      autoLoadEntities: true,
    }),
    JobModule,
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 60,
      },
    ]),
    UserModule,
    TelegramModule,
    AuthModule,
    SubscriptionModule,
    SentJobsModule,
    FavoritesModule,
    AiModule,
    CvModule,
    AiMatchedJobsModule,
    ScrapersModule,
    EmailModule,
    StatsModule,
    LinkedinSearchModule,
    HrModule,
    QuickApplyModule,
    SearchModule,
  ],
  controllers: [AppController],
  providers: [AppService, ScheduleService],
})
export class AppModule {}
