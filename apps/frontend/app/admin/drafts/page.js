import { cookies } from 'next/headers';
import DraftList from '../../components/DraftList';
import { draftPage, getDrafts } from '../../lib/drafts.mjs';

export default async function DraftsPage({ searchParams }) {
  const page = draftPage((await searchParams).page);
  const session = (await cookies()).get('session');
  const drafts = await getDrafts(session?.value, page);
  return <DraftList drafts={drafts} page={page} />;
}
