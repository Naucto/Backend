import { ApiHideProperty, ApiProperty } from '@nestjs/swagger';

/** What a sign-in answers with; the refresh token travels in a cookie instead. */
export class AccessTokenResponseDto {
  @ApiProperty({ example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...' })
  access_token!: string;

  @ApiProperty({
    description:
      'Seconds during which a sensitive change does not ask who you are again; 0 when it does',
    example: 900,
  })
  recent_for!: number;
}

/** A password change ends the session it was asked from, and answers the one that follows it. */
export class PasswordChangedDto extends AccessTokenResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;
}

/** The pair a sign-in mints; only the access token leaves in the body. */
export class AuthResponseDto extends AccessTokenResponseDto {
  @ApiHideProperty()
  refresh_token!: string;
}
