import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/** The formats oEmbed names. Only JSON is answered; XML is refused as the protocol says. */
export const OEMBED_FORMATS = ['json', 'xml'] as const;
export type OembedFormat = (typeof OEMBED_FORMATS)[number];

/** What a consumer asks, by the oEmbed protocol (oembed.com). */
export class OembedQueryDto {
  @ApiProperty({
    description: "The address of a game's page or of its frame on the web app",
    example: 'https://naucto.net/play/0193aaaa-0000-7000-8000-000000000001',
  })
  @IsString()
  @MaxLength(2048)
  url!: string;

  @ApiPropertyOptional({ description: 'The widest frame the consumer can show, in pixels' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxwidth?: number;

  @ApiPropertyOptional({ description: 'The tallest frame the consumer can show, in pixels' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxheight?: number;

  @ApiPropertyOptional({ enum: OEMBED_FORMATS, default: 'json' })
  @IsOptional()
  @IsIn(OEMBED_FORMATS)
  format?: OembedFormat;
}

/** A game as a frame another site shows, by the oEmbed protocol: a `rich` answer. */
export class OembedDto {
  @ApiProperty({ enum: ['1.0'] })
  version!: '1.0';

  @ApiProperty({ enum: ['rich'] })
  type!: 'rich';

  @ApiProperty({ example: 'Naucto' })
  provider_name!: string;

  @ApiProperty({ example: 'https://naucto.net' })
  provider_url!: string;

  @ApiProperty({ example: 'Cave Diver' })
  title!: string;

  @ApiProperty({ example: 'theo' })
  author_name!: string;

  @ApiProperty({ example: 'https://naucto.net/u/theo' })
  author_url!: string;

  @ApiProperty({ description: 'The iframe that shows the game' })
  html!: string;

  @ApiProperty({ example: 640 })
  width!: number;

  @ApiProperty({ example: 360 })
  height!: number;

  @ApiPropertyOptional({ description: "The game's cover" })
  thumbnail_url?: string;

  @ApiProperty({ description: 'Seconds the answer may be kept', example: 3600 })
  cache_age!: number;
}
