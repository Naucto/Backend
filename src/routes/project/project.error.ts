import { HttpException, HttpStatus } from '@nestjs/common';

import type { CoverShapeDto } from './dto/cover-shape.dto';
import { PROJECT_COVER_HEIGHT, PROJECT_COVER_WIDTH } from './dto/project-field-limits';
import type { ProjectHiddenDto } from './dto/project-hidden.dto';
import type { ProjectTooLargeDto } from './dto/project-size.dto';

export const PROJECT_NOT_PUBLISHED_CODE = 'PROJECT_NOT_PUBLISHED';

/** Raised when a release is asked of a project that has none on the hub. */
export class ProjectNotPublishedException extends HttpException {
  constructor(projectId: string) {
    super(
      {
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
        code: PROJECT_NOT_PUBLISHED_CODE,
        message: `Project with ID ${projectId} is not published`,
      },
      HttpStatus.BAD_REQUEST,
    );
  }
}

export const PROJECT_HIDDEN_CODE = 'PROJECT_HIDDEN';

/**
 * Raised wherever a game moderation withholds is asked for as a release, or asked to change what
 * the hub would show of it. Told apart from a game that does not exist: its owner and its players
 * are owed the difference.
 */
export class ProjectHiddenException extends HttpException {
  constructor() {
    super(
      {
        statusCode: HttpStatus.FORBIDDEN,
        error: 'Forbidden',
        code: PROJECT_HIDDEN_CODE,
        message: 'This game is unavailable',
      } satisfies ProjectHiddenDto,
      HttpStatus.FORBIDDEN,
    );
  }
}

export const PROJECT_TOO_LARGE_CODE = 'PROJECT_TOO_LARGE';

/** Raised when a game's stored document exceeds the publishing budget. */
export class ProjectTooLargeException extends HttpException {
  constructor(
    readonly contentBytes: number,
    readonly maxContentBytes: number,
  ) {
    super(
      {
        statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
        error: 'Payload Too Large',
        code: PROJECT_TOO_LARGE_CODE,
        message:
          `Project content is ${contentBytes} bytes, ` + `above the ${maxContentBytes} bytes limit`,
        contentBytes,
        maxContentBytes,
      } satisfies ProjectTooLargeDto,
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }
}

export const COVER_SHAPE_CODE = 'COVER_SHAPE';

/** Raised when a cover is not the shape of a disk's label, read from its header. */
export class CoverShapeException extends HttpException {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    super(
      {
        statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
        error: 'Unprocessable Entity',
        code: COVER_SHAPE_CODE,
        message: `A cover has the shape of ${PROJECT_COVER_WIDTH}×${PROJECT_COVER_HEIGHT} and is no larger, not ${width}×${height}`,
        width,
        height,
      } satisfies CoverShapeDto,
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
