import Link from 'next/link';
import SiteHeader from './components/SiteHeader';
import Badge from './components/Badge';
import { formatPrice, getProducts } from './lib/products';

export default async function Home({ searchParams }) {
  const params = await searchParams;
  const query = typeof params.q === 'string' ? params.q.slice(0, 120) : '';
  const page = typeof params.page === 'string' && /^\d{1,5}$/.test(params.page) ? Math.min(41667, Math.max(1, Number(params.page))) : 1;
  const products = await getProducts(query, (page - 1) * 24);
  const pageLink = (number) => `/?${new URLSearchParams({ q: query, page: String(number) })}`;
  return (
    <>
      <SiteHeader />
      <main className="container">
        <section className="hero">
          <div><Badge>ЗАПЧАСТИ ДЛЯ ВАШЕГО АВТО</Badge><h1>Найдите нужную деталь</h1><p>Каталог автозапчастей и объявлений в одном месте.</p></div>
          <form action="/" className="search-form">
            <label className="sr-only" htmlFor="search">Поиск запчастей</label>
            <input id="search" name="q" defaultValue={query} maxLength={120} placeholder="Название запчасти" />
            <button type="submit">Найти</button>
          </form>
        </section>
        <section className="catalog">
          <div className="section-heading"><div><p className="eyebrow">КАТАЛОГ</p><h2>{query ? 'Результаты поиска' : 'Последние объявления'}</h2></div><Link href="/account/products" className="text-link">Мои объявления →</Link></div>
          {products === null ? <div className="empty-state">Каталог временно недоступен. Попробуйте позже.</div> : products.length === 0 ? <div className="empty-state">{query ? 'По вашему запросу ничего не найдено.' : 'Объявлений пока нет.'}</div> : <div className="product-grid">{products.map((product) => <Link className="product-card" href={`/products/${product.id}`} key={product.id}><div className="product-placeholder">Автозапчасть</div><div className="product-card-body"><h3>{product.title}</h3><p>{product.description || 'Описание не указано'}</p><strong>{formatPrice(product.price)}</strong></div></Link>)}</div>}
        {products && (page > 1 || products.length === 24) && <nav className="pagination" aria-label="Страницы каталога">{page > 1 && <Link className="button button-outline" href={pageLink(page - 1)}>← Назад</Link>}<span>Страница {page}</span>{products.length === 24 && page < 41667 && <Link className="button button-outline" href={pageLink(page + 1)}>Далее →</Link>}</nav>}
        </section>
        </main>
      <footer className="site-footer">Разборка · Площадка автозапчастей</footer>
    </>
  );
}
