/**
 * Team image rows are usable only while an explicit, non-deleted scope exists.
 * Keeping the predicate in one place prevents list and submit paths drifting.
 */
export function oneClickFilmReferenceImageScopeSql(options: {
  team: boolean;
  imageAlias?: string;
}): string {
  if (!options.team) return '';
  const imageAlias = options.imageAlias ?? 'a';
  return `AND EXISTS (
    SELECT 1 FROM team_resource_scopes s
    WHERE s.resourceType = 'image' AND s.resourceId = ${imageAlias}.id AND s.deletedAt IS NULL
  )`;
}
