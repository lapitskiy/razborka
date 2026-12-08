const API_URL = process.env.API_INTERNAL_URL || 'http://razborka-parts-api:8000';

async function proxy(request, { params }) {
  const { path } = await params;
  if (path.some((segment) => segment === '.' || segment === '..')) {
    return Response.json({ detail: 'Not found' }, { status: 404 });
  }

  const target = new URL(`/api/${path.join('/')}${new URL(request.url).search}`, API_URL);
  const headers = new Headers();
  for (const name of ['cookie', 'content-type', 'x-requested-with']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';

  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? await request.text() : undefined,
      cache: 'no-store',
      redirect: 'manual',
    });
    const response = new Response([204, 205, 304].includes(upstream.status) ? null : upstream.body, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') || 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
    for (const cookie of upstream.headers.getSetCookie()) {
      response.headers.append('set-cookie', cookie);
    }
    return response;
  } catch {
    return Response.json({ detail: 'API unavailable' }, { status: 503 });
  }
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const DELETE = proxy;
