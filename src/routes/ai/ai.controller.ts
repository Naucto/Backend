import { pipeline } from 'node:stream/promises';

import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseEnumPipe,
  Post,
  Query,
  Req,
  Res,
  UnprocessableEntityException,
  UploadedFiles,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Response } from 'express';

import {
  Public,
  RequiresAssistant,
  RequiresAuth,
  RequiresRecentAuth,
} from '../../auth/access/access.decorators';
import { RequestFromAssistant, RequestWithUser } from '../../auth/auth.types';
import { ProjectCollaboratorGuard } from '../../auth/guards/project.guard';
import { ParseIdPipe } from '../../common/pipes/parse-id.pipe';
import { GameBlobsUpload } from '../project/game-blob-upload.decorator';
import { GAME_CONTENT_TYPE } from '../project/project-content.service';
import { DownloadedFile } from '../s3/s3.interface';
import { AiService, AiTokenError } from './ai.service';
import { AiProvenanceService } from './ai-provenance.service';
import { AiWorkspaceService, GameBlob } from './ai-workspace.service';
import {
  AI_WORKSPACE_PARTS,
  AiConnectionDto,
  AiDeclarationCreateDto,
  AiDeclarationDto,
  AiDeviceAuthorizationDto,
  AiDeviceDescriptionDto,
  AiDeviceRequestDto,
  AiGrantDto,
  AiProvenanceDto,
  AiReachableProjectDto,
  AiSaveDto,
  AiSaveQueryDto,
  AiSaveWriteDto,
  AiTokenDto,
  AiTokenErrorDto,
  AiTokenRequestDto,
  AiWorkspaceDto,
  AiWorkspacePart,
  AiWorkspaceReviewDto,
} from './dto/ai.dto';

type StateFiles = Partial<Record<'draft' | 'base', Express.Multer.File[]>>;

/** A file field a request must carry, as the other game uploads ask for theirs. */
function required(files: StateFiles | undefined, name: 'draft' | 'base'): GameBlob {
  const [file] = files?.[name] ?? [];
  if (!file) {
    throw new UnprocessableEntityException(`The ${name} file is required`);
  }
  return file;
}

/** A game document sent back as it is kept: bytes the server never read. */
async function sendState(
  res: Response,
  file: DownloadedFile,
  headers: Record<string, string> = {},
): Promise<void> {
  res.set({
    'Content-Type': GAME_CONTENT_TYPE,
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(file.contentLength),
    'Cache-Control': 'no-store',
    ...headers,
  });
  await pipeline(file.body, res);
}

const MINUTE_MS = 60_000;

const BINARY = {
  'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
} as const;

/**
 * The OAuth device flow an assistant connects with (RFC 8628): public to the session guard, since
 * what asks is the assistant, before it holds anything. Throttled per address: a hosted MCP asks
 * and polls for all its users from one, hence budgets far above what one assistant needs.
 */
@ApiTags('ai-oauth')
@Controller('ai/oauth')
@Public()
@UseGuards(ThrottlerGuard)
export class AiOAuthController {
  constructor(private readonly ai: AiService) {}

  @Post('device')
  @HttpCode(HttpStatus.OK)
  @Throttle({ identity: { limit: 60, ttl: MINUTE_MS } })
  @ApiOperation({ summary: 'Ask for a code to show the owner, and the address to type it at' })
  @ApiResponse({ status: HttpStatus.OK, type: AiDeviceAuthorizationDto })
  @ApiResponse({ status: HttpStatus.TOO_MANY_REQUESTS, description: 'Too many codes asked for' })
  async device(@Body() dto: AiDeviceRequestDto): Promise<AiDeviceAuthorizationDto> {
    return this.ai.startDevice(dto);
  }

  @Post('token')
  @HttpCode(HttpStatus.OK)
  @Throttle({ identity: { limit: 600, ttl: MINUTE_MS } })
  @ApiOperation({ summary: 'Swap an approved device code, or a refresh token, for tokens' })
  @ApiResponse({ status: HttpStatus.OK, type: AiTokenDto })
  @ApiResponse({ status: HttpStatus.TOO_MANY_REQUESTS, description: 'Too many requests' })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    type: AiTokenErrorDto,
    description: 'Not yet, too fast, refused, expired or revoked',
  })
  async token(@Body() dto: AiTokenRequestDto): Promise<AiTokenDto> {
    if (dto.grant_type === 'refresh_token') {
      if (!dto.refresh_token) {
        throw new AiTokenError('invalid_request', 'refresh_token is required');
      }
      return this.ai.refresh(dto.refresh_token);
    }
    if (!dto.device_code) {
      throw new AiTokenError('invalid_request', 'device_code is required');
    }
    return this.ai.exchangeDevice(dto.device_code);
  }
}

/** What the owner answers a code with, and the assistants they connected. */
@ApiTags('ai')
@Controller('ai')
@RequiresAuth()
export class AiGrantsController {
  constructor(private readonly ai: AiService) {}

  @Get('device/:code')
  @ApiOperation({ summary: 'What asks to connect with this code' })
  @ApiParam({ name: 'code', example: 'ACDE-FGHJ' })
  @ApiResponse({ status: HttpStatus.OK, type: AiDeviceDescriptionDto })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'No such code, expired or already answered',
  })
  async describe(@Param('code') code: string): Promise<AiDeviceDescriptionDto> {
    return this.ai.describeDevice(code);
  }

  @Post('device/:code/approve')
  @RequiresRecentAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Connect the assistant to the caller’s account' })
  @ApiParam({ name: 'code', example: 'ACDE-FGHJ' })
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  async approve(@Req() req: RequestWithUser, @Param('code') code: string): Promise<void> {
    await this.ai.answerDevice(code, req.user.id, true);
  }

  @Post('device/:code/deny')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Refuse the connection' })
  @ApiParam({ name: 'code', example: 'ACDE-FGHJ' })
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  async deny(@Req() req: RequestWithUser, @Param('code') code: string): Promise<void> {
    await this.ai.answerDevice(code, req.user.id, false);
  }

  @Get('grants')
  @ApiOperation({ summary: 'The assistants connected to the account' })
  @ApiResponse({ status: HttpStatus.OK, type: [AiGrantDto] })
  async grants(@Req() req: RequestWithUser): Promise<AiGrantDto[]> {
    return this.ai.listGrants(req.user.id);
  }

  @Delete('grants')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Disconnect every assistant everywhere, at once',
    description: 'Those approved that have not picked up their tokens yet are refused as well.',
  })
  @ApiResponse({ status: HttpStatus.NO_CONTENT, description: 'Disconnected, or there was none' })
  async revokeAll(@Req() req: RequestWithUser): Promise<void> {
    await this.ai.revokeAllGrants(req.user.id);
  }

  @Delete('grants/:grantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Disconnect an assistant everywhere' })
  @ApiParam({ name: 'grantId', format: 'uuid' })
  @ApiResponse({ status: HttpStatus.NO_CONTENT })
  async revoke(
    @Req() req: RequestWithUser,
    @Param('grantId', ParseIdPipe) grantId: string,
  ): Promise<void> {
    await this.ai.revokeGrant(req.user.id, grantId);
  }
}

/** A project's AI workspace and provenance, for whoever works on the project. */
@ApiTags('ai')
@Controller('ai/projects/:id')
@RequiresAuth()
@UseGuards(ProjectCollaboratorGuard)
@ApiResponse({ status: HttpStatus.FORBIDDEN, description: 'Not a collaborator of the project' })
@ApiResponse({ status: HttpStatus.NOT_FOUND, description: 'No such project' })
export class AiProjectController {
  constructor(
    private readonly workspace: AiWorkspaceService,
    private readonly provenances: AiProvenanceService,
  ) {}

  @Get('workspace')
  @ApiOperation({ summary: 'Where the assistant’s workspace stands: the revision a review names' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: HttpStatus.OK, type: AiWorkspaceDto })
  async workspaceOf(@Param('id', ParseIdPipe) id: string): Promise<AiWorkspaceDto> {
    return this.workspace.forEditor(id);
  }

  @Get('workspace/:part')
  @ApiOperation({
    summary: 'What the assistant made (`draft`), or the user state it started from (`base`)',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'part', enum: AI_WORKSPACE_PARTS })
  @ApiProduces('application/octet-stream')
  @ApiResponse({ status: HttpStatus.OK, content: BINARY })
  @ApiResponse({ status: HttpStatus.NOT_FOUND, description: 'The assistant wrote nothing yet' })
  async workspacePart(
    @Param('id', ParseIdPipe) id: string,
    @Param('part', new ParseEnumPipe(AI_WORKSPACE_PARTS)) part: AiWorkspacePart,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.workspace.partForEditor(id, part);
    if (!file) {
      throw new NotFoundException('The assistant wrote nothing yet');
    }
    await sendState(res, file);
  }

  @Post('workspace/review')
  @GameBlobsUpload(['base', 'draft'])
  @ApiOperation({
    summary: 'Hand back the document with the kept changes in it, and the changes still waiting',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: AiWorkspaceReviewDto })
  @ApiResponse({ status: HttpStatus.CREATED, type: AiWorkspaceDto })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'The assistant wrote since it was read',
  })
  async review(
    @Param('id', ParseIdPipe) id: string,
    @Body() dto: AiWorkspaceReviewDto,
    @UploadedFiles() files?: StateFiles,
  ): Promise<AiWorkspaceDto> {
    return this.workspace.review(id, {
      revision: dto.revision,
      base: required(files, 'base'),
      draft: required(files, 'draft'),
      categories: dto.categories ?? [],
    });
  }

  @Post('declarations')
  @ApiOperation({ summary: 'Say AI was used outside the assistant' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: HttpStatus.CREATED, type: AiDeclarationDto })
  async declare(
    @Req() req: RequestWithUser,
    @Param('id', ParseIdPipe) id: string,
    @Body() dto: AiDeclarationCreateDto,
  ): Promise<AiDeclarationDto> {
    return this.provenances.declare(id, req.user.id, dto.categories, dto.note);
  }

  @Get('provenance')
  @ApiOperation({ summary: 'What AI made part of the game, and what was declared' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: HttpStatus.OK, type: AiProvenanceDto })
  async provenance(@Param('id', ParseIdPipe) id: string): Promise<AiProvenanceDto> {
    return this.provenances.provenance(id);
  }
}

/**
 * The Naucto MCP's routes, and the only ones an assistant's access token opens: the application's
 * guard verifies it and refuses the account behind it as it would in person. `X-Naucto-Project`
 * names the project.
 */
@ApiTags('ai-mcp')
@Controller('ai/mcp')
@RequiresAssistant()
export class AiMcpController {
  constructor(
    private readonly ai: AiService,
    private readonly workspace: AiWorkspaceService,
  ) {}

  private connectionOf(
    req: RequestFromAssistant,
    project?: string,
  ): ReturnType<AiService['connection']> {
    return this.ai.connection(req.user.id, req.authInfo.assistantGrant, project);
  }

  @Get('connection')
  @ApiOperation({ summary: 'The project a key and X-Naucto-Project point at' })
  @ApiResponse({ status: HttpStatus.OK, type: AiConnectionDto })
  async connection(
    @Req() req: RequestFromAssistant,
    @Headers('x-naucto-project') project?: string,
  ): Promise<AiConnectionDto> {
    const { projectId, userId, name, expiresAt } = await this.connectionOf(req, project);
    return { projectId, userId, name, expiresAt };
  }

  @Get('projects')
  @ApiOperation({ summary: 'Every project the key reaches' })
  @ApiResponse({ status: HttpStatus.OK, type: [AiReachableProjectDto] })
  async projects(@Req() req: RequestFromAssistant): Promise<AiReachableProjectDto[]> {
    return this.ai.reachable(req.user.id);
  }

  @Get('workspace')
  @ApiOperation({
    summary: 'The assistant’s draft, the base it started from, or the latest user save',
    description: 'The revision the next write names is in `X-Naucto-Revision`.',
  })
  @ApiProduces('application/octet-stream')
  @ApiResponse({ status: HttpStatus.OK, content: BINARY })
  async read(
    @Req() req: RequestFromAssistant,
    @Query() query: AiSaveQueryDto,
    @Res() res: Response,
    @Headers('x-naucto-project') project?: string,
  ): Promise<void> {
    const { projectId } = await this.connectionOf(req, project);
    const { file, revision, updatedAt } = await this.workspace.read(projectId, query.source);
    await sendState(res, file, {
      'X-Naucto-Revision': String(revision),
      'X-Naucto-Updated-At': updatedAt.toISOString(),
    });
  }

  @Post('workspace')
  @GameBlobsUpload(['draft', 'base'])
  @ApiOperation({ summary: 'Write the assistant’s draft; never the user’s project' })
  @ApiBody({ type: AiSaveWriteDto })
  @ApiResponse({ status: HttpStatus.CREATED, type: AiSaveDto })
  @ApiResponse({ status: HttpStatus.CONFLICT, description: 'Written since it was read' })
  async write(
    @Req() req: RequestFromAssistant,
    @Body() dto: AiSaveWriteDto,
    @UploadedFiles() files?: StateFiles,
    @Headers('x-naucto-project') project?: string,
  ): Promise<AiSaveDto> {
    const { projectId } = await this.connectionOf(req, project);
    const [base] = files?.base ?? [];
    return this.workspace.write(projectId, {
      revision: dto.revision,
      draft: required(files, 'draft'),
      ...(base ? { base } : {}),
    });
  }
}
