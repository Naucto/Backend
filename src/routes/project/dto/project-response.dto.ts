import { ApiProperty } from '@nestjs/swagger';
import { MonetizationType, ProjectStatus } from '@prisma/client';

import { UserSummaryDto } from '../../friends/dto/friend.dto';
import { DiskStyleDto } from './disk-style.dto';

export class UserBasicInfoDto {
  @ApiProperty({
    format: 'uuid',
    example: '3f2b8c1e-9d4a-4e6f-8a7b-1c2d3e4f5a6b',
    description: 'The unique identifier of the user',
  })
  id!: string;

  @ApiProperty({
    example: 'john_doe',
    description: 'The username',
  })
  username!: string;
}

export class ProjectResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    description: 'The unique identifier of the project',
  })
  id!: string;

  @ApiProperty({
    description: 'The name of the project',
    example: 'MySuperVideoGame',
  })
  name!: string;

  @ApiProperty({
    description: 'A short description of the project',
    example: 'A 2D platformer game with pixel art graphics',
  })
  shortDesc!: string;

  @ApiProperty({
    description: 'A detailed description of the project',
    example: 'This game features multiple levels, power-ups, and boss fights.',
    type: String,
    nullable: true,
  })
  longDesc?: string | null;

  @ApiProperty({
    description: 'Tags associated with the project',
    example: ['Roguelike', 'Action', 'Custom Jam'],
    type: [String],
  })
  tags!: string[];

  @ApiProperty({
    description: 'URL to the project icon',
    example: 'https://example.com/icons/MySuperVideoGame.png',
    type: String,
    nullable: true,
  })
  iconUrl?: string | null;

  @ApiProperty({
    description:
      'Address of the cover, usable as is: it changes when the cover does. Null without a cover. Absent from answers that neither list nor open a project',
    example:
      'https://cdn.example.com/projects/7c9e6679-7425-40de-944b-e07fc1f90ae7/image?v=5d41402abc4b2a76b9719d911017c592',
    type: String,
    nullable: true,
    required: false,
  })
  coverUrl?: string | null;

  @ApiProperty({
    description:
      'Address of the short gameplay clip, usable as is: it changes when the clip does. Null without a clip. Absent from answers that neither list nor open a project',
    example:
      'https://cdn.example.com/projects/7c9e6679-7425-40de-944b-e07fc1f90ae7/clip?v=5d41402abc4b2a76b9719d911017c592',
    type: String,
    nullable: true,
    required: false,
  })
  clipUrl?: string | null;

  @ApiProperty({
    description:
      'The disk its author chose. Null when none was chosen: a client then derives a colour from the id. Absent from answers that neither list nor open a project',
    type: DiskStyleDto,
    nullable: true,
    required: false,
  })
  disk?: DiskStyleDto | null;

  @ApiProperty({
    description: 'The current status of the project',
    enum: ProjectStatus,
    example: ProjectStatus.IN_PROGRESS,
  })
  status!: ProjectStatus;

  @ApiProperty({
    description: 'The monetization strategy for this project',
    enum: MonetizationType,
    example: MonetizationType.NONE,
  })
  monetization!: MonetizationType;

  @ApiProperty({
    example: 99.99,
    description: 'The price of the project, if applicable',
    type: Number,
    nullable: true,
  })
  price?: number | null;

  @ApiProperty({
    format: 'uuid',
    example: '3f2b8c1e-9d4a-4e6f-8a7b-1c2d3e4f5a6b',
    description: 'The ID of the user who owns this project',
  })
  userId!: string;

  @ApiProperty({
    example: '2023-04-15T12:00:00Z',
    description: 'The date and time when the project was created',
  })
  createdAt!: Date;

  @ApiProperty({
    example: '2023-05-15T12:00:00Z',
    description: 'The date and time when the project was last updated',
  })
  updatedAt!: Date;

  @ApiProperty({
    example: '2023-05-20T12:00:00Z',
    description: 'The date and time when the project was last published',
    type: String,
    nullable: true,
  })
  publishedAt?: Date | null;

  @ApiProperty({
    example: null,
    description:
      'Set while moderation withholds the game: it is off the hub and cannot be published',
    type: String,
    nullable: true,
  })
  hiddenAt?: Date | null;

  @ApiProperty({
    example: 123,
    description: "The number of times players opened this game's play page",
  })
  viewCount!: number;

  @ApiProperty({
    example: 123,
    description: 'The number of unique players who have interacted with this project',
  })
  uniquePlayers!: number;

  @ApiProperty({
    example: 87,
    description: 'The number of likes received by the project',
  })
  likes!: number;

  @ApiProperty({
    example: 12,
    description: 'The number of comments on the project',
    required: false,
  })
  commentCount?: number;

  @ApiProperty({
    example: 7,
    description: 'The number of forks created from this project',
    required: false,
  })
  forkCount?: number;

  @ApiProperty({
    format: 'uuid',
    example: 'c1a5f0de-3b7a-4f2e-9d6c-8e4b2a1f0c3d',
    description: 'The ID of the project this was forked from, if any',
    type: String,
    nullable: true,
    required: false,
  })
  forkedFromId?: string | null;
}

export class ProjectExResponseDto extends ProjectResponseDto {
  @ApiProperty({
    description: 'The users collaborating on this project',
    type: [UserBasicInfoDto],
  })
  collaborators!: UserBasicInfoDto[];

  @ApiProperty({
    description: 'The creator of this project',
    type: UserBasicInfoDto,
  })
  creator!: UserBasicInfoDto;
}

export class OpenedProjectResponseDto extends ProjectExResponseDto {
  @ApiProperty({
    description:
      'Those who work on this project, its creator included, whom the caller blocked. Empty for ' +
      'everyone else: it never says that the caller is the one blocked. Those who are in the ' +
      'editor now are the ones `GET /work-sessions/info/:id` also lists',
    type: [UserSummaryDto],
  })
  blockedMembers!: UserSummaryDto[];
}

export class PaginatedProjectsResponseDto {
  @ApiProperty({
    description: 'The projects included in the current page',
    type: [ProjectExResponseDto],
  })
  projects!: ProjectExResponseDto[];

  @ApiProperty({
    description: 'The total number of projects matching the request',
    example: 128,
  })
  total!: number;

  @ApiProperty({
    description: 'The current page number',
    example: 1,
  })
  page!: number;

  @ApiProperty({
    description: 'The number of projects requested per page',
    example: 25,
  })
  limit!: number;
}

export class ProjectsCountResponseDto {
  @ApiProperty({
    description: 'The total number of projects matching the request',
    example: 27,
  })
  total!: number;
}

export class ForkProjectResponseDto extends ProjectExResponseDto {}

export class SignedUrlResponseDto {
  @ApiProperty({
    example: 'https://cdn.example.com/release/7c9e6679-7425-40de-944b-e07fc1f90ae7?v=abc123',
    description: 'The CDN URL of the file',
  })
  signedUrl!: string;
}
