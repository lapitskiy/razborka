import Link from 'next/link';
import { notFound } from 'next/navigation';
import SiteHeader from '../../components/SiteHeader';
import { formatPrice, getProduct } from '../../lib/products';

export default async function ProductPage({ params }) {
  const { id } = await params;
  const { product, unavailable } = await getProduct(id);
  if (!product && !unavailable) notFound();
  return <><SiteHeader /><main className="container detail"><Link className="text-link" href="/">← Все объявления</Link>{unavailable ? <div className="empty-state">Каталог временно недоступен.</div> : <article className="detail-card"><div className="product-placeholder detail-image">Автозапчасть</div><div><p className="eyebrow">ОБЪЯВЛЕНИЕ № {product.id}</p><h1>{product.title}</h1><strong className="detail-price">{formatPrice(product.price)}</strong><h2>Описание</h2><p className="description">{product.description || 'Описание не указано.'}</p></div></article>}</main></>;
}
