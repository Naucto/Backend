import { ApiProperty } from '@nestjs/swagger';
import { SignInProvider } from '@prisma/client';

export class LinkedAccountDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: SignInProvider, enumName: 'SignInProvider' })
  provider!: SignInProvider;

  @ApiProperty({
    description: 'Address or login of the outside account when it last signed in',
    example: 'user@example.com',
  })
  label!: string;

  @ApiProperty({ description: 'When it was linked' })
  createdAt!: Date;
}

/** Everything an account can sign in with. */
export class SignInMethodsDto {
  @ApiProperty()
  hasPassword!: boolean;

  @ApiProperty({
    description: 'False when the account has one way in left, which cannot be unlinked',
  })
  canUnlink!: boolean;

  @ApiProperty({ description: 'Oldest first', type: [LinkedAccountDto] })
  links!: LinkedAccountDto[];
}

export class LinkedElsewhereDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'This account is already linked to another Naucto account' })
  message!: string;

  @ApiProperty({ enum: ['LINKED_ELSEWHERE'] })
  code!: 'LINKED_ELSEWHERE';
}

export class LastSignInMethodDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'This is the only way to sign in to your account' })
  message!: string;

  @ApiProperty({ enum: ['LAST_SIGN_IN_METHOD'] })
  code!: 'LAST_SIGN_IN_METHOD';
}
