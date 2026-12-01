import ProjectDetailPage from '@/components/workbench/ProjectDetailPage';

export default async function LocalProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ProjectDetailPage id={id} />;
}
