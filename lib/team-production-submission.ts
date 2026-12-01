const PROJECT_SUBMISSION = /^\/api\/projects\/[^/]+\/(?:run|scene-jobs|video-run|video-jobs|script-generation|script-studio\/tasks(?:\/[^/]+\/retry)?|script-studio\/scripts\/[^/]+\/regenerate|final-edit\/start)$/;
const CHILD_SUBMISSION = /^\/api\/(?:jobs\/[^/]+\/(?:retry|resume-poll|regenerate)|shot-sets\/[^/]+\/(?:apply-scene|video-jobs(?:\/batch)?)|video-jobs(?:\/[^/]+\/(?:retry|resume-poll))?|final-edit-(?:jobs\/[^/]+\/retry|variants\/[^/]+\/render)|canvas\/(?:[^/]+\/runs|tasks\/[^/]+\/(?:resume|download-retry))|one-click-film\/[^/]+\/(?:generation|scripts)|batch-production\/(?:batches\/[^/]+\/(?:exports|assets\/analyze)|tasks\/[^/]+\/retry))$/;

const PROJECT_RUN = /^\/api\/projects\/[^/]+\/run$/;
const GROUP_REWORK = /^\/api\/final-edit-groups\/[^/]+\/rework\/[^/]+$/;
const FILM_REWORK = /^\/api\/one-click-film\/[^/]+\/rework$/;
const FILM_PACKAGING = /^\/api\/one-click-film\/[^/]+\/packaging$/;
const DURATION_RESOLUTION = /^\/api\/final-edit-groups\/[^/]+\/duration-resolution$/;

export function teamSubmissionCommand(path: string, method: string) {
  if (method !== 'POST') return undefined;
  if (GROUP_REWORK.test(path)) return 'type';
  if (PROJECT_RUN.test(path) || FILM_REWORK.test(path) || FILM_PACKAGING.test(path) || DURATION_RESOLUTION.test(path)) return 'action';
}

export function isTeamProductionSubmission(path: string, method: string, command?: string) {
  if (method === 'PUT') return /^\/api\/batch-production\/batches\/[^/]+\/start$/.test(path);
  if (method !== 'POST') return false;
  if (PROJECT_RUN.test(path)) return command === 'start' || command === 'resume';
  if (GROUP_REWORK.test(path)) return command === 'generate_image' || command === 'generate_video';
  if (FILM_REWORK.test(path)) return command === 'create' || command === 'convert-hd';
  if (FILM_PACKAGING.test(path)) return command === 'generate-cover';
  if (DURATION_RESOLUTION.test(path)) return command === 'smart_fit' || command === 'retry_with_changes' || command === 'accept_actual';
  return PROJECT_SUBMISSION.test(path) || CHILD_SUBMISSION.test(path);
}
