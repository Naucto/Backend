import { Module } from '@nestjs/common';

import { RecentAuthentication } from './recent-authentication';

/** Apart from AuthModule, which imports the modules whose changes ask for it. */
@Module({ providers: [RecentAuthentication], exports: [RecentAuthentication] })
export class RecentAuthenticationModule {}
