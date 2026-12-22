import { HttpStatus } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { uuidOf } from '../../../test/uuid';
import { RequestWithOptionalUser } from '../../auth/auth.types';
import { HubService } from '../project/hub.service';
import { EdgeService } from '../s3/edge.service';
import { S3Service } from '../s3/s3.service';
import { ProfileAssetService } from './profile-asset.service';
import { UserPublicController } from './user.public.controller';
import { UserService } from './user.service';

const anyone = { user: null } as RequestWithOptionalUser;

describe('UserPublicController', () => {
  let controller: UserPublicController;
  let userService: {
    findPublicProfileByUsername: jest.Mock;
    searchPublic: jest.Mock;
  };
  let s3Service: { getFileMetadataOrNull: jest.Mock };
  let edgeService: { getCDNUrl: jest.Mock };
  let hubService: { fetchUserTotals: jest.Mock };

  beforeEach(async () => {
    userService = {
      findPublicProfileByUsername: jest.fn(),
      searchPublic: jest.fn(),
    };
    s3Service = {
      getFileMetadataOrNull: jest.fn(),
    };
    edgeService = {
      getCDNUrl: jest.fn(),
    };
    hubService = {
      fetchUserTotals: jest.fn().mockResolvedValue({
        gameCount: 7,
        totalPlays: 1240,
        totalLikes: 318,
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserPublicController],
      providers: [
        ProfileAssetService,
        {
          provide: UserService,
          useValue: userService,
        },
        {
          provide: S3Service,
          useValue: s3Service,
        },
        {
          provide: EdgeService,
          useValue: edgeService,
        },
        {
          provide: HubService,
          useValue: hubService,
        },
      ],
    }).compile();

    controller = module.get<UserPublicController>(UserPublicController);
  });

  describe('search', () => {
    it('should answer an empty box with nothing rather than the first ten accounts', async () => {
      const result = await controller.search(anyone, '   ');

      expect(result.data).toEqual([]);
      expect(userService.searchPublic).not.toHaveBeenCalled();
    });

    it("should carry each person's picture, so a face is recognisable in the list", async () => {
      userService.searchPublic.mockResolvedValue([
        { id: uuidOf(12), username: 'louis', nickname: 'Louis' },
      ]);
      s3Service.getFileMetadataOrNull.mockResolvedValue({ ETag: '"abc"' });
      edgeService.getCDNUrl.mockReturnValue(`https://cdn.example/users/${uuidOf(12)}/profile`);

      const result = await controller.search(anyone, 'lou');

      expect(userService.searchPublic).toHaveBeenCalledWith(null, 'lou', 10);
      expect(result.data).toEqual([
        {
          id: uuidOf(12),
          username: 'louis',
          nickname: 'Louis',
          profileImageUrl: `https://cdn.example/users/${uuidOf(12)}/profile?v=abc`,
        },
      ]);
    });
  });

  it('should search for the person whose token came with the request', async () => {
    userService.searchPublic.mockResolvedValue([]);

    await controller.search({ user: { id: uuidOf(1) } } as RequestWithOptionalUser, 'lou');

    expect(userService.searchPublic).toHaveBeenCalledWith(uuidOf(1), 'lou', 10);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('getPublicProfileByUsername', () => {
    it('should return a public user profile response', async () => {
      const publicProfile = {
        id: uuidOf(1),
        username: 'Madeline',
        nickname: 'Maddy',
        description: 'Hello',
        createdAt: new Date('2025-03-14T09:00:00.000Z'),
      };

      userService.findPublicProfileByUsername.mockResolvedValue(publicProfile);
      s3Service.getFileMetadataOrNull
        .mockResolvedValueOnce({ ETag: '"profile-etag"' })
        .mockResolvedValueOnce(null);
      edgeService.getCDNUrl.mockReturnValue('https://cdn.example.com/profile');

      await expect(
        controller.getPublicProfileByUsername(
          { user: { id: uuidOf(5) } } as RequestWithOptionalUser,
          'Madeline',
        ),
      ).resolves.toEqual({
        statusCode: HttpStatus.OK,
        message: 'Public user profile retrieved successfully',
        data: {
          ...publicProfile,
          gameCount: 7,
          totalPlays: 1240,
          totalLikes: 318,
          profileImageUrl: 'https://cdn.example.com/profile?v=profile-etag',
          backgroundImageUrl: null,
        },
      });
      expect(userService.findPublicProfileByUsername).toHaveBeenCalledWith('Madeline');
      expect(hubService.fetchUserTotals).toHaveBeenCalledWith(uuidOf(5), uuidOf(1));
      expect(s3Service.getFileMetadataOrNull).toHaveBeenCalledWith(`users/${uuidOf(1)}/profile`);
      expect(s3Service.getFileMetadataOrNull).toHaveBeenCalledWith(`users/${uuidOf(1)}/background`);
    });
  });
});
