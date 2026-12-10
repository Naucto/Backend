import { BadRequestException, Injectable } from '@nestjs/common';
import { AiDeclaration, Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { AiCategory, AiDeclarationDto, AiProvenanceDto } from './dto/ai.dto';

/**
 * Adds to what AI made part of a game, never takes from it: a kept change and a declaration only
 * ever add. Each category is pushed only where it is missing, so two writers cannot double one.
 */
export async function addAiCategories(
  tx: Prisma.TransactionClient,
  projectId: string,
  categories: readonly AiCategory[],
): Promise<void> {
  for (const category of categories) {
    await tx.project.updateMany({
      where: { id: projectId, NOT: { aiCategories: { has: category } } },
      data: { aiCategories: { push: category } },
    });
  }
}

const declarationOf = (declaration: AiDeclaration): AiDeclarationDto => ({
  id: declaration.id,
  categories: declaration.categories,
  note: declaration.note,
  createdAt: declaration.createdAt,
});

/** What a project says about the AI it used. */
@Injectable()
export class AiProvenanceService {
  constructor(private readonly prisma: PrismaService) {}

  /** AI used outside the tracked workflow. Like a kept change, it only ever adds categories. */
  async declare(
    projectId: string,
    userId: string,
    categories: AiCategory[],
    note: string,
  ): Promise<AiDeclarationDto> {
    if (!categories.length) {
      throw new BadRequestException('Declare at least one category');
    }
    const declaration = await this.prisma.$transaction(async (tx) => {
      await addAiCategories(tx, projectId, categories);
      return tx.aiDeclaration.create({ data: { projectId, userId, categories, note } });
    });
    return declarationOf(declaration);
  }

  async provenance(projectId: string): Promise<AiProvenanceDto> {
    const project = await this.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { aiCategories: true },
    });
    const declarations = await this.prisma.aiDeclaration.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return {
      categories: project.aiCategories,
      declarations: declarations.map(declarationOf),
    };
  }
}
