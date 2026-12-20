import {
  Controller,
  Get,
  Header,
  HttpStatus,
  NotImplementedException,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';

import { Public } from '../../auth/access/access.decorators';
import { OembedDto, OembedQueryDto } from './dto/oembed.dto';
import { ProjectHiddenDto } from './dto/project-hidden.dto';
import { ProjectId } from './project-id.decorator';
import { ShareService } from './share.service';

/**
 * Pages for readers outside the app: crawlers of link previews and of search engines, which the
 * web app's server sends here. An hour of caching is what a game edited since may lag behind.
 */
@ApiTags('share')
@Controller('share')
@Public()
export class ShareController {
  constructor(private readonly shareService: ShareService) {}

  @Get('sitemap.xml')
  @Header('Content-Type', 'application/xml; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=3600')
  @ApiOperation({ summary: 'List every game on the hub, as a sitemap for search engines' })
  @ApiProduces('application/xml')
  @ApiResponse({ status: HttpStatus.OK, description: 'The sitemap', schema: { type: 'string' } })
  async gamesSitemap(): Promise<string> {
    return this.shareService.gamesSitemap();
  }

  @Get('play/:id')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=3600')
  @ApiOperation({
    summary: 'The link preview tags of a game on the hub, as a page for the crawlers of previews',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'Project ID' })
  @ApiProduces('text/html')
  @ApiResponse({ status: HttpStatus.OK, description: 'The page', schema: { type: 'string' } })
  @ApiResponse({ status: HttpStatus.FORBIDDEN, type: ProjectHiddenDto })
  @ApiResponse({ status: HttpStatus.NOT_FOUND, description: 'No game on the hub by this id' })
  async gamePreview(@ProjectId() id: string): Promise<string> {
    return this.shareService.gamePreview(id);
  }

  @Get('oembed')
  @Header('Cache-Control', 'public, max-age=3600')
  @ApiOperation({
    summary: 'A game as a frame another site shows, by the oEmbed protocol (JSON only)',
  })
  @ApiResponse({ status: HttpStatus.OK, type: OembedDto })
  @ApiResponse({ status: HttpStatus.FORBIDDEN, type: ProjectHiddenDto })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Not the address of a game on the hub',
  })
  @ApiResponse({ status: HttpStatus.NOT_IMPLEMENTED, description: 'A format other than JSON' })
  async oembed(@Query() query: OembedQueryDto): Promise<OembedDto> {
    if (query.format === 'xml') {
      throw new NotImplementedException('Only JSON is answered');
    }
    return this.shareService.oembed({
      url: query.url,
      maxWidth: query.maxwidth,
      maxHeight: query.maxheight,
    });
  }
}
