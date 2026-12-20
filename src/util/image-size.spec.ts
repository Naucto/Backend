import {
  gifOf,
  jpegOf,
  pngOf,
  webpExtendedOf,
  webpLosslessOf,
  webpLossyOf,
} from '../../test/image-headers';
import { readImageSize } from './image-size';

describe('readImageSize', () => {
  it.each([
    ['a PNG', pngOf(450, 360)],
    ['a GIF', gifOf(450, 360)],
    ['a lossy WebP', webpLossyOf(450, 360)],
    ['a lossless WebP', webpLosslessOf(450, 360)],
    ['an extended WebP', webpExtendedOf(450, 360)],
    ['a baseline JPEG', jpegOf(450, 360)],
    ['a progressive JPEG', jpegOf(450, 360, 0xc2)],
  ])('reads the size %s states', (_, bytes) => {
    expect(readImageSize(bytes)).toEqual({ width: 450, height: 360 });
  });

  it('tells width from height', () => {
    expect(readImageSize(pngOf(600, 800))).toEqual({ width: 600, height: 800 });
    expect(readImageSize(jpegOf(600, 800))).toEqual({ width: 600, height: 800 });
    expect(readImageSize(webpLosslessOf(16383, 1))).toEqual({ width: 16383, height: 1 });
    expect(readImageSize(webpExtendedOf(20000, 3))).toEqual({ width: 20000, height: 3 });
  });

  it('reads a buffer that is a view on a larger one', () => {
    const larger = Buffer.concat([Buffer.alloc(7), pngOf(225, 180)]);

    expect(readImageSize(larger.subarray(7))).toEqual({ width: 225, height: 180 });
  });

  it.each([
    ['nothing', Buffer.alloc(0)],
    ['text', Buffer.from('<svg width="450" height="360"></svg>')],
    ['a PNG cut short', pngOf(450, 360).subarray(0, 20)],
    ['a JPEG with no frame', jpegOf(450, 360).subarray(0, 26)],
    [
      'a WebP of an unknown chunk',
      Buffer.concat([webpLossyOf(1, 1).subarray(0, 12), Buffer.from('ALPH'), Buffer.alloc(20)]),
    ],
  ])('answers null for %s', (_, bytes) => {
    expect(readImageSize(bytes)).toBeNull();
  });
});
