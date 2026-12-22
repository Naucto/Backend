import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';

import { PrismaService } from '../../prisma/prisma.service';
import { worksOn } from '../../visibility/works-on';

function projectRequestOf(context: ExecutionContext): { userId: string; projectId: string } {
  const request = context.switchToHttp().getRequest();
  const user = request.user;
  const rawProjectId: unknown = request.params.id;

  if (!user || typeof rawProjectId !== 'string' || !isUUID(rawProjectId)) {
    throw new ForbiddenException('Invalid user or project ID');
  }

  return { userId: user.id, projectId: rawProjectId };
}

@Injectable()
export class ProjectCreatorGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { userId, projectId } = projectRequestOf(context);

    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { creator: { select: { id: true } } },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    if (project.creator.id !== userId) {
      throw new ForbiddenException('You are not the creator of this project');
    }

    return true;
  }
}

@Injectable()
export class ProjectCollaboratorGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { userId, projectId } = projectRequestOf(context);

    if ((await this.prisma.project.count({ where: { id: projectId, ...worksOn(userId) } })) > 0) {
      return true;
    }

    if ((await this.prisma.project.count({ where: { id: projectId } })) === 0) {
      throw new NotFoundException('Project not found');
    }

    throw new ForbiddenException('No access to this project');
  }
}
