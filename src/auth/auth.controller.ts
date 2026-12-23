import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiExtraModels,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Request, Response } from 'express';

import {
  ConflictErrorResponseDto,
  ValidationErrorResponseDto,
} from '../common/validation/error-response.dto';
import { CreateUserDto } from '../routes/user/dto/create-user.dto';
import { AllowedWhileSuspended, Public, RequiresAuth } from './access/access.decorators';
import { AuthService } from './auth.service';
import { RequestWithUser } from './auth.types';
import { REFRESH_COOKIE_NAME, refreshCookieOptions } from './auth.utils';
import {
  AccountLinkRequiredDto,
  AuthErrorResponseDto,
  PendingLinkExpiredDto,
  ProofRefusedDto,
  REAUTHENTICATION_REQUIRED_RESPONSE,
  UnconfirmedSignInDto,
} from './dto/auth-error-response.dto';
import {
  AccessTokenResponseDto,
  AuthResponseDto,
  PasswordChangedDto,
} from './dto/auth-response.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import {
  EmailAddressDto,
  RegisterResponseDto,
  ResetPasswordDto,
  VerifyEmailDto,
} from './dto/email-flows.dto';
import { GithubLoginDto, GoogleCodeDto, LoginDto, MicrosoftLoginDto } from './dto/login.dto';
import { PasswordPolicyDto } from './dto/password-policy.dto';
import { CompletePendingLinkDto, proofOf, ReauthenticateDto } from './dto/proof.dto';
import { PASSWORD_POLICY } from './password-policy';
import { decryptRefreshToken, encryptRefreshToken } from './refresh-cookie.crypto';

const MINUTE_MS = 60_000;

const THROTTLE_SETTINGS = { identity: { limit: 5, ttl: MINUTE_MS } };
/** Runs before the body is validated, so it may be anything. */
const pendingLinkOf = ({ body }: { body?: { pendingLink?: unknown } }): string =>
  typeof body?.pendingLink === 'string' ? body.pendingLink : '';

/**
 * What bounds the guesses at a password is the count per address: a new offer, with a count of its
 * own, only takes another sign-in through the provider. The count per offer is there so that a class
 * behind one address does not share five tries.
 */
const PENDING_LINK_THROTTLE = {
  identity: { ...THROTTLE_SETTINGS.identity, getTracker: pendingLinkOf },
  ip: { limit: 60, ttl: MINUTE_MS },
};
const UNCONFIRMED_SIGN_IN_RESPONSE = {
  status: HttpStatus.FORBIDDEN,
  description: 'Address of the account still to be confirmed (code EMAIL_NOT_VERIFIED)',
  type: UnconfirmedSignInDto,
};
const ACCOUNT_LINK_REQUIRED_RESPONSE = {
  status: HttpStatus.CONFLICT,
  description:
    'An account has this address, which the provider does not vouch for: prove it is yours to link the two (code ACCOUNT_LINK_REQUIRED)',
  type: AccountLinkRequiredDto,
};
const TOO_MANY_REQUESTS_RESPONSE = {
  status: HttpStatus.TOO_MANY_REQUESTS,
  description: 'Too many requests',
};

@ApiTags('auth')
@ApiExtraModels(
  AuthErrorResponseDto,
  ValidationErrorResponseDto,
  ProofRefusedDto,
  UnconfirmedSignInDto,
)
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  private setRefreshCookie(res: Response, token: string): void {
    res.cookie(REFRESH_COOKIE_NAME, encryptRefreshToken(token), {
      ...refreshCookieOptions(),
      maxAge: this.authService.getRefreshTokenMaxAgeMs(),
    });
  }

  /** Hands a freshly minted pair out: the refresh token as a cookie, the access token in the body. */
  private issue(res: Response, pair: AuthResponseDto): AccessTokenResponseDto {
    this.setRefreshCookie(res, pair.refresh_token);
    return { access_token: pair.access_token, recent_for: pair.recent_for };
  }

  @Public()
  @Post('login')
  @ApiOperation({ summary: 'Authenticate a user and return an access token' })
  @ApiBody({ type: LoginDto })
  @ApiResponse({
    status: 201,
    description: 'User logged in successfully',
    type: AccessTokenResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @ApiResponse({
    status: 403,
    description: 'Email address not confirmed (code EMAIL_NOT_VERIFIED)',
    type: AuthErrorResponseDto,
  })
  async login(
    @Body() loginDto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    return this.issue(res, await this.authService.login(loginDto.email, loginDto.password));
  }

  @Public()
  @Get('password-policy')
  @ApiOperation({
    summary: 'The password rule this deployment enforces, so a form can enforce the same one',
  })
  @ApiResponse({ status: HttpStatus.OK, type: PasswordPolicyDto })
  getPasswordPolicy(): PasswordPolicyDto {
    return {
      minLength: PASSWORD_POLICY.minLength,
      minCharacterClasses: PASSWORD_POLICY.minCharacterClasses,
      // A copy, so the response never aliases the array the validators read.
      characterClasses: [...PASSWORD_POLICY.characterClasses],
    };
  }

  @Public()
  @Post('register')
  @UseGuards(ThrottlerGuard)
  @Throttle(THROTTLE_SETTINGS)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @ApiOperation({
    summary: 'Register a new user and mail them the link that confirms their address',
    description: 'Nobody is signed in: the account signs in once the mailed link is followed.',
  })
  @ApiBody({ type: CreateUserDto })
  @ApiResponse({
    status: 201,
    description: 'User registered, confirmation link mailed',
    type: RegisterResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Bad request', type: ValidationErrorResponseDto })
  @ApiResponse({
    status: 409,
    description: 'Email or username already in use',
    type: ConflictErrorResponseDto,
  })
  async register(@Body() createUserDto: CreateUserDto): Promise<RegisterResponseDto> {
    return this.authService.register(createUserDto);
  }

  @Public()
  @Post('verify-email')
  @UseGuards(ThrottlerGuard)
  @Throttle(THROTTLE_SETTINGS)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Confirm an email address from the mailed link, without signing anyone in',
  })
  @ApiBody({ type: VerifyEmailDto })
  @ApiResponse({ status: 204, description: 'Address confirmed' })
  @ApiResponse({
    status: 400,
    description: 'Link invalid, already used or expired (code INVALID_EMAIL_TOKEN)',
    type: AuthErrorResponseDto,
  })
  async verifyEmail(@Body() dto: VerifyEmailDto): Promise<void> {
    await this.authService.verifyEmail(dto.token);
  }

  @Public()
  @Post('resend-verification')
  @UseGuards(ThrottlerGuard)
  @Throttle(THROTTLE_SETTINGS)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Mail a new confirmation link to an unconfirmed account',
    description:
      'Answers 204 whether or not the address has an account, and sends at most one a minute.',
  })
  @ApiBody({ type: EmailAddressDto })
  @ApiResponse({ status: 204, description: 'Sent if the address has an unconfirmed account' })
  async resendVerification(@Body() dto: EmailAddressDto): Promise<void> {
    await this.authService.resendVerification(dto.email);
  }

  @Public()
  @Post('forgot-password')
  @UseGuards(ThrottlerGuard)
  @Throttle(THROTTLE_SETTINGS)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Mail a password reset link',
    description:
      'Answers 204 whether or not the address has an account, and sends at most one a minute.',
  })
  @ApiBody({ type: EmailAddressDto })
  @ApiResponse({ status: 204, description: 'Sent if the address has an account' })
  async forgotPassword(@Body() dto: EmailAddressDto): Promise<void> {
    await this.authService.requestPasswordReset(dto.email);
  }

  @Public()
  @Post('reset-password')
  @ApiOperation({
    summary: 'Set a new password from the mailed link, ending every other session',
  })
  @ApiBody({ type: ResetPasswordDto })
  @ApiResponse({
    status: 201,
    description: 'Password changed, signed in',
    type: AccessTokenResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Password rejected (violations), or link invalid, already used or expired (code INVALID_EMAIL_TOKEN)',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(ValidationErrorResponseDto) },
        { $ref: getSchemaPath(AuthErrorResponseDto) },
      ],
    },
  })
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    return this.issue(res, await this.authService.resetPassword(dto.token, dto.newPassword));
  }

  @Public()
  @Post('google/code')
  @ApiOperation({ summary: 'Authenticate with Google authorization code + PKCE' })
  @ApiBody({ type: GoogleCodeDto })
  @ApiResponse({
    status: 201,
    description: 'Login successful with Google',
    type: AccessTokenResponseDto,
  })
  @ApiResponse({ status: 401, description: 'Invalid Google code or code_verifier' })
  @ApiResponse(UNCONFIRMED_SIGN_IN_RESPONSE)
  @ApiResponse(ACCOUNT_LINK_REQUIRED_RESPONSE)
  async loginWithGoogleCode(
    @Body() dto: GoogleCodeDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    return this.issue(
      res,
      await this.authService.loginWithProvider({ provider: 'google', credential: dto }),
    );
  }

  @Public()
  @Post('github')
  @ApiOperation({
    summary: 'Authenticate with GitHub OAuth authorization code',
  })
  @ApiBody({ type: GithubLoginDto })
  @ApiResponse({
    status: 201,
    description: 'Login successful with GitHub',
    type: AccessTokenResponseDto,
  })
  @ApiResponse({ status: 401, description: 'Invalid or expired GitHub code' })
  @ApiResponse(UNCONFIRMED_SIGN_IN_RESPONSE)
  @ApiResponse(ACCOUNT_LINK_REQUIRED_RESPONSE)
  async loginWithGithub(
    @Body() githubLoginDto: GithubLoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    return this.issue(
      res,
      await this.authService.loginWithProvider({
        provider: 'github',
        credential: githubLoginDto.code,
      }),
    );
  }

  @Public()
  @Post('microsoft')
  @ApiOperation({
    summary: 'Authenticate with Microsoft ID token',
  })
  @ApiBody({ type: MicrosoftLoginDto })
  @ApiResponse({
    status: 201,
    description: 'Login successful with Microsoft',
    type: AccessTokenResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Invalid Microsoft ID token',
  })
  @ApiResponse(UNCONFIRMED_SIGN_IN_RESPONSE)
  @ApiResponse(ACCOUNT_LINK_REQUIRED_RESPONSE)
  async loginWithMicrosoft(
    @Body() microsoftLoginDto: MicrosoftLoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    return this.issue(
      res,
      await this.authService.loginWithProvider({
        provider: 'microsoft',
        credential: microsoftLoginDto.token,
      }),
    );
  }

  @Public()
  @Post('pending-link')
  @UseGuards(ThrottlerGuard)
  @Throttle(PENDING_LINK_THROTTLE)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @ApiOperation({
    summary: 'Link the outside account a sign-in offered to link, and sign in',
    description:
      'Takes what the sign-in answered with ACCOUNT_LINK_REQUIRED, and a proof that the Naucto account is yours. A refused proof can be tried again with the same `pendingLink`.',
  })
  @ApiBody({ type: CompletePendingLinkDto })
  @ApiResponse({ status: 201, description: 'Linked, signed in', type: AccessTokenResponseDto })
  @ApiResponse({
    status: 403,
    description:
      'Not a proof of that account (code PROOF_REFUSED), address still to be confirmed (code EMAIL_NOT_VERIFIED), or account suspended (code ACCOUNT_SUSPENDED)',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(ProofRefusedDto) },
        { $ref: getSchemaPath(UnconfirmedSignInDto) },
      ],
    },
  })
  @ApiResponse({
    status: 410,
    description: 'Unknown, already used, replaced or too old (code PENDING_LINK_EXPIRED)',
    type: PendingLinkExpiredDto,
  })
  async completePendingLink(
    @Body() dto: CompletePendingLinkDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    return this.issue(
      res,
      await this.authService.completePendingLink(dto.pendingLink, proofOf(dto.proof)),
    );
  }

  @Public()
  @Post('refresh')
  @ApiOperation({
    summary: 'Refresh the access token using refresh token cookie',
  })
  @ApiResponse({
    status: 201,
    description: 'Access token refreshed successfully',
    type: AccessTokenResponseDto,
  })
  @ApiResponse({ status: 401, description: 'Refresh token missing or invalid' })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    const refreshCookie = req.cookies[REFRESH_COOKIE_NAME];
    if (!refreshCookie) {
      throw new UnauthorizedException('Refresh token missing');
    }

    let refresh_token: string;
    try {
      refresh_token = decryptRefreshToken(refreshCookie);
    } catch {
      res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions());
      throw new UnauthorizedException('Invalid refresh token');
    }

    return this.issue(res, await this.authService.refreshToken(refresh_token));
  }

  @Post('reauthenticate')
  @AllowedWhileSuspended()
  @RequiresAuth()
  @UseGuards(ThrottlerGuard)
  @Throttle(THROTTLE_SETTINGS)
  @ApiResponse(TOO_MANY_REQUESTS_RESPONSE)
  @ApiOperation({
    summary: 'Prove that the account signed in to is yours, for a change that asks for it',
    description:
      'Takes the password, or a sign-in through a provider this account is linked to. The access token it answers allows those changes for `recent_for` seconds.',
  })
  @ApiBody({ type: ReauthenticateDto })
  @ApiResponse({ status: 201, description: 'Proven', type: AccessTokenResponseDto })
  @ApiResponse({
    status: 403,
    description: 'Wrong password, or an outside account of somebody else (code PROOF_REFUSED)',
    type: ProofRefusedDto,
  })
  async reauthenticate(
    @Body() dto: ReauthenticateDto,
    @Req() req: RequestWithUser,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AccessTokenResponseDto> {
    return this.issue(
      res,
      await this.authService.reauthenticate(
        req.user.id,
        req.authInfo.sessionId,
        proofOf(dto.proof),
      ),
    );
  }

  @Patch('password')
  @AllowedWhileSuspended()
  @RequiresAuth()
  @ApiOperation({
    summary: 'Change the password, or set one on an account that has none',
    description:
      'Asks for a recent authentication, or for the current password in its place. Ends every session, and opens the one it answers.',
  })
  @ApiBody({ type: ChangePasswordDto })
  @ApiResponse({
    status: 200,
    description: 'Password changed; the access token it was asked with names a session that ended',
    type: PasswordChangedDto,
  })
  @ApiResponse({ status: 401, description: 'Current password incorrect' })
  @ApiResponse(REAUTHENTICATION_REQUIRED_RESPONSE)
  async changePassword(
    @Body() dto: ChangePasswordDto,
    @Req() req: RequestWithUser,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PasswordChangedDto> {
    const pair = await this.authService.changePassword(req.user.id, dto.newPassword, {
      password: dto.currentPassword,
      sessionId: req.authInfo.sessionId,
    });

    return { success: true, ...this.issue(res, pair) };
  }

  /**
   * The refresh cookie is scoped to the refresh route and never reaches this one: the session is
   * the one the access token names.
   */
  @Post('logout')
  @AllowedWhileSuspended()
  @HttpCode(HttpStatus.OK)
  @RequiresAuth()
  @ApiOperation({
    summary: 'Sign out this device and clear the refresh token cookie',
    description: 'The other devices stay signed in.',
  })
  @ApiResponse({
    status: 200,
    description: 'Logout successful',
    schema: { example: { success: true } },
  })
  async logout(
    @Req() req: RequestWithUser,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ success: boolean }> {
    await this.authService.signOut(req.user.id, req.authInfo.sessionId);
    res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions());
    return { success: true };
  }

  @Post('logout/others')
  @AllowedWhileSuspended()
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequiresAuth()
  @ApiOperation({
    summary: 'Sign out every other device, at once',
    description:
      'This one stays signed in. Connected assistants are not devices, and stay connected. An access token from before sessions were named answers 401: renew it, and ask again.',
  })
  @ApiResponse({ status: 204, description: 'Signed out, or there was no other' })
  async logoutOthers(@Req() req: RequestWithUser): Promise<void> {
    await this.authService.signOutOthers(req.user.id, req.authInfo.sessionId);
  }
}
