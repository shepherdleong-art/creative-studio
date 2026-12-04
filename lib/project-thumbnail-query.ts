export function projectThumbnailSubquery(options: {
  projectIdExpression: string;
  team: boolean;
}): string {
  const teamLifecycle = options.team
    ? `AND EXISTS (
        SELECT 1
        FROM team_resource_scopes scope
        WHERE scope.resourceType = 'image' AND scope.resourceId = image_assets.id
          AND scope.deletedAt IS NULL
      )`
    : '';
  return `(
    SELECT path
    FROM image_assets
    WHERE projectId = ${options.projectIdExpression}
      AND (
        (role = 'output' AND usage = 'scene_gen')
        OR (
          role = 'input' AND usage IN ('scene_seed', 'detail_page')
          AND EXISTS (
            SELECT 1 FROM projects workflow
            WHERE workflow.id = ${options.projectIdExpression}
              AND workflow.workflowType = 'one_click_film'
          )
        )
      )
      ${teamLifecycle}
    ORDER BY
      CASE
        WHEN role = 'output' AND usage = 'scene_gen' THEN 0
        WHEN role = 'input' AND usage = 'scene_seed' THEN 1
        WHEN role = 'input' AND usage = 'detail_page' THEN 2
      END ASC,
      createdAt ASC,
      id ASC
    LIMIT 1
  )`;
}
