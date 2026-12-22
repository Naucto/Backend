import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PersonalColour } from '@prisma/client';

export class PublicUserProfileDto {
  @ApiProperty({
    description: 'User ID',
    format: 'uuid',
    example: '3f2b8c1e-9d4a-4e6f-8a7b-1c2d3e4f5a6b',
  })
  id!: string;

  @ApiProperty({ description: 'Username', example: 'xX_DarkGamer_Xx' })
  username!: string;

  @ApiPropertyOptional({
    description: 'Display name',
    example: 'JohnDoe',
    type: String,
    nullable: true,
  })
  nickname?: string | null;

  @ApiPropertyOptional({
    description: 'User profile description',
    example: 'I love making games',
    type: String,
    nullable: true,
  })
  description?: string | null;

  @ApiPropertyOptional({
    description: 'Public CDN URL of the profile image (if any)',
    example: 'https://cdn.example.com/users/3f2b8c1e-9d4a-4e6f-8a7b-1c2d3e4f5a6b/profile?v=abc123',
    type: String,
    nullable: true,
  })
  profileImageUrl?: string | null;

  @ApiPropertyOptional({
    description: 'Public CDN URL of the profile background image (if any)',
    example:
      'https://cdn.example.com/users/3f2b8c1e-9d4a-4e6f-8a7b-1c2d3e4f5a6b/background?v=abc123',
    type: String,
    nullable: true,
  })
  backgroundImageUrl?: string | null;

  @ApiPropertyOptional({
    description: 'The accent this person is drawn in; null until they pick one',
    enum: PersonalColour,
    nullable: true,
  })
  colour?: PersonalColour | null;

  @ApiProperty({
    description: 'When the account was created',
    example: '2025-03-14T09:00:00.000Z',
  })
  createdAt!: Date;

  @ApiPropertyOptional({
    description:
      'Published games this person owns, of those the reader is shown: none when the reader ' +
      'blocked them',
    example: 7,
  })
  gameCount?: number;

  @ApiPropertyOptional({
    description: 'Total plays across the games counted',
    example: 12400,
  })
  totalPlays?: number;

  @ApiPropertyOptional({
    description: 'Total likes across the games counted',
    example: 318,
  })
  totalLikes?: number;
}
