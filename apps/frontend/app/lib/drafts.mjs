const API_URL = process.env.API_INTERNAL_URL || 'http://razborka-parts-api:8000';

export function draftPage(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,5}$/.test(value)) return 1;
  const page = Number(value);
  return page <= 100000 ? page : 1;
}

export async function getDrafts(session, page) {
  if (!session) return null;
  try {
    const response = await fetch(`${API_URL}/api/admin/drafts?page=${page}`, {
      headers: { cookie: `session=${session}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (!Array.isArray(data.items) || typeof data.has_more !== 'boolean') return null;
    return data;
  } catch {
    return null;
  }
}
