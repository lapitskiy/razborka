const API_URL = process.env.API_INTERNAL_URL || 'http://razborka-parts-api:8000';

export async function getProducts(query = '', offset = 0) {
  try {
    const response = await fetch(`${API_URL}/api/products?q=${encodeURIComponent(query)}&offset=${offset}`, { cache: 'no-store' });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

export async function getProduct(id) {
  if (!/^\d+$/.test(id)) return { product: null, unavailable: false };
  try {
    const response = await fetch(`${API_URL}/api/products/${id}`, { cache: 'no-store' });
    if (response.status === 404) return { product: null, unavailable: false };
    if (!response.ok) return { product: null, unavailable: true };
    return { product: await response.json(), unavailable: false };
  } catch {
    return { product: null, unavailable: true };
  }
}

export function formatPrice(price) {
  return `${new Intl.NumberFormat('ru-RU').format(price)} ₽`;
}
