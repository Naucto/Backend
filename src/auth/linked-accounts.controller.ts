import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';

import { ParseIdPipe } from '../common/pipes/parse-id.pipe';
import {
  AllowedWhileSuspended,
  RequiresAuth,
  RequiresRecentAuth,
} from './access/access.decorators';
import { AuthService } from './auth.service';
import { RequestWithUser } from './auth.types';
import {
  LastSignInMethodDto,
  LinkedAccountDto,
  LinkedElsewhereDto,
  SignInMethodsDto,
} from './dto/linked-account.dto';
import { providerCredentialOf, ProviderSignInDto } from './dto/proof.dto';
import { LinkedAccountsService } from './linked-accounts.service';

/** Each change is mailed, so it is held to what a person does by hand. */
const THROTTLE_SETTINGS = { identity: { limit: 10, ttl: 60_000 } };
const TOO_MANY_REQUESTS_RESPONSE = {
  status: HttpStatus.TOO_MANY_REQUESTS,
  description: 'Too many requests',
};

@ApiTags('auth')
@Controller('auth/links')
@RequiresAuth()
export class LinkedAccountsController {
  constructor(
    private readonly authService: AuthService,
    private readonly linkedAccounts: LinkedAccountsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'What your account can sign in with' })
  @ApiResponse({ status: HttpStatus.OK, type: SignInMethodsDto })
  async list(@Req() req: RequestWithUser): Promise<SignInMethodsDto> {
    return this.linkedAccounts.listOf(req.user.id);
  }

  @Post()
  @RequiresRecentAuth()
  @UseGuards(ThrottlerGuard)
  @Throttle(THROTTLE_SETTINGS)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @ApiOperation({
    summary: 'Link an outside account to yours, whatever its address',
    description:
      'Answers the link it already had when it was yours. A sign-in the provider refuses answers 403 with the code PROOF_REFUSED.',
  })
  @ApiBody({ type: ProviderSignInDto })
  @ApiResponse({ status: HttpStatus.CREATED, type: LinkedAccountDto })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'Linked to another Naucto account (code LINKED_ELSEWHERE)',
    type: LinkedElsewhereDto,
  })
  async link(
    @Body() dto: ProviderSignInDto,
    @Req() req: RequestWithUser,
  ): Promise<LinkedAccountDto> {
    return this.authService.linkAccount(
      req.user.id,
      req.authInfo.sessionId,
      providerCredentialOf(dto),
    );
  }

  @Delete(':id')
  @AllowedWhileSuspended()
  @RequiresRecentAuth()
  @UseGuards(ThrottlerGuard)
  @Throttle(THROTTLE_SETTINGS)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Unlink an outside account, which stops signing in to yours',
    description:
      'From then on no address links an outside account to yours by itself, this one included.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: HttpStatus.NO_CONTENT, description: 'Unlinked' })
  @ApiResponse({ status: HttpStatus.NOT_FOUND, description: 'No such link on your account' })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'The only way in the account has left (code LAST_SIGN_IN_METHOD)',
    type: LastSignInMethodDto,
  })
  async unlink(@Param('id', ParseIdPipe) id: string, @Req() req: RequestWithUser): Promise<void> {
    await this.linkedAccounts.unlink(req.user.id, id);
  }
}
