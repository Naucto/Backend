import { uuidOf } from '../../test/uuid';
import { PrismaService } from '../prisma/prisma.service';
import { VisibilityService } from './visibility.service';
import { visibleTo } from './visible-to';

const viewer = uuidOf(1);

describe('visibleTo', () => {
  it('leaves out whoever the viewer blocked, and nobody who blocked them', () => {
    expect(visibleTo(viewer, 'person')).toEqual({
      blocksReceived: { none: { blockerId: viewer } },
    });
  });

  it('hides an activity from both sides', () => {
    expect(visibleTo(viewer, 'activity')).toEqual({
      blocksReceived: { none: { blockerId: viewer } },
      blocksMade: { none: { blockedId: viewer } },
    });
  });

  it('hides nobody from a reader without an account, who blocked nobody', async () => {
    const service = new VisibilityService({} as PrismaService);

    expect(visibleTo(null, 'activity')).toEqual({});
    await expect(service.visibleAmong(null, [uuidOf(2)], 'person')).resolves.toEqual(
      new Set([uuidOf(2)]),
    );
  });
});
