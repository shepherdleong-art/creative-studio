export interface ProjectListItem {
  id: string;
  name: string;
  workflowType?: string;
  createdAt: string;
  lastOpenedAt?: string | null;
  model: string;
  status: string;
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  totalUsageCostMicros: number;
  thumbnailImageUrl?: string;
}

export function projectListItem({
  id, name, workflowType, createdAt, lastOpenedAt, model, status,
  totalJobs, completedJobs, failedJobs, totalUsageCostMicros, thumbnailImageUrl,
}: ProjectListItem): ProjectListItem {
  return {
    id, name, workflowType, createdAt, lastOpenedAt, model, status,
    totalJobs, completedJobs, failedJobs, totalUsageCostMicros, thumbnailImageUrl,
  };
}
