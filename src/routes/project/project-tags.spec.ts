import { PROJECT_MAX_TAGS, PROJECT_TAG_MAX_LENGTH } from './dto/project-field-limits';
import { normalizeTags } from './project-tags';

describe('normalizeTags', () => {
  it('cuts a long tag rather than refusing it, and drops what the cut makes a repeat', () => {
    const long = 'Retro '.repeat(10);

    expect(normalizeTags([long, long.toLowerCase(), 'Arcade'])).toEqual([
      long.slice(0, PROJECT_TAG_MAX_LENGTH).trimEnd(),
      'Arcade',
    ]);
  });

  it('trims, drops empties and keeps the first tags only', () => {
    const many = Array.from({ length: PROJECT_MAX_TAGS + 3 }, (_, i) => ` t${i} `);

    expect(normalizeTags(['', ...many])).toEqual(
      many.slice(0, PROJECT_MAX_TAGS).map((tag) => tag.trim()),
    );
    expect(normalizeTags(undefined)).toEqual([]);
  });
});
