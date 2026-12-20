import { PROJECT_MAX_TAGS, PROJECT_TAG_MAX_LENGTH } from './dto/project-field-limits';

/**
 * Trims, cuts each tag to `PROJECT_TAG_MAX_LENGTH`, drops empties, keeps at most
 * `PROJECT_MAX_TAGS`, and drops a tag that repeats an earlier one in another case.
 */
export function normalizeTags(tags?: string[]): string[] {
  if (!tags) {
    return [];
  }

  const normalized = tags
    .map((tag) => tag.trim().slice(0, PROJECT_TAG_MAX_LENGTH).trimEnd())
    .filter((tag) => tag.length > 0)
    .slice(0, PROJECT_MAX_TAGS);

  return normalized.filter(
    (tag, index, array) =>
      array.findIndex((candidate) => candidate.toLocaleLowerCase() === tag.toLocaleLowerCase()) ===
      index,
  );
}
