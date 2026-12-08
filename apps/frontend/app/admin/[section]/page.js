import { notFound } from 'next/navigation';
import { ADMIN_SECTIONS } from '../../lib/admin-sections';

export default async function AdminSection({ params }) {
  const { section } = await params;
  const item = ADMIN_SECTIONS.find((entry) => entry.href === `/admin/${section}`);
  if (!item) notFound();

  return (
    <>
      <h1>{item.label}</h1>
      <p>Раздел в разработке.</p>
    </>
  );
}
