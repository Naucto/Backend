import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MinLength, ValidateIf } from 'class-validator';

import { PasswordStrength } from '../../common/decorators/password-strength';
import { violation } from '../../common/validation/violation';
import { PASSWORD_POLICY } from '../password-policy';

export class ChangePasswordDto {
  @ApiProperty({
    description:
      'Current password, for a session that last authenticated too long ago; refused when wrong',
    required: false,
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  currentPassword?: string;

  @ApiProperty({
    description: 'New password',
    minLength: PASSWORD_POLICY.minLength,
  })
  @IsString()
  @IsNotEmpty({ context: violation('PASSWORD_REQUIRED') })
  @MinLength(PASSWORD_POLICY.minLength, {
    message: `Password must be at least ${String(PASSWORD_POLICY.minLength)} characters`,
    context: violation('PASSWORD_TOO_SHORT'),
  })
  @PasswordStrength({ context: violation('PASSWORD_TOO_WEAK') })
  newPassword!: string;
}
