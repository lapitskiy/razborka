import { cookies } from 'next/headers';

const API_URL = process.env.API_INTERNAL_URL || 'http://razborka-parts-api:8000';

export async function getSession() {
  const session = (await cookies()).get('session');
  if (!session) return null;

  try {
    const response = await fetch(`${API_URL}/api/auth/me`, {
      headers: { cookie: `session=${session.value}` },
      cache: 'no-store',
    });
    return response.ok ? response.json() : null;
  } catch {
    return null;
  }
}
