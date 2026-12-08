'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { formatPrice } from '../lib/products';

export default function AvitoCatalog() {
  const [catalog, setCatalog] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function readCatalog(page, signal) {
    const response = await fetch(`/api/admin/catalog?page=${page}`, { cache: 'no-store', signal });
    if (!response.ok) throw new Error('Не удалось загрузить сохранённый каталог.');
    return response.json();
  }

  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    readCatalog(1, controller.signal)
      .then(setCatalog)
      .catch((err) => { if (err.name !== 'AbortError') setError(err.message); })
      .finally(() => { if (!controller.signal.aborted) setPending(false); });
    return () => controller.abort();
  }, []);

  async function load(page) {
    setPending(true);
    setError('');
    try {
      setCatalog(await readCatalog(page));
    } catch (err) {
      setError(err.message || 'Не удалось загрузить сохранённый каталог.');
    } finally {
      setPending(false);
    }
  }

  async function refresh() {
    setPending(true);
    setError('');
    let refreshError = '';
    try {
      let page = 1;
      let hasMore;
      do {
        const response = await fetch(`/api/admin/catalog/refresh?page=${page}`, {
          method: 'POST',
          headers: { 'x-requested-with': 'XMLHttpRequest' },
          cache: 'no-store',
        });
        if (response.status === 424) throw new Error('Укажите действующие настройки Avito в разделе «Настройки → API».');
        if (!response.ok) throw new Error('Не удалось полностью обновить объявления Avito. Проверьте настройки и попробуйте ещё раз.');
        const result = await response.json();
        hasMore = result.has_more;
        page += 1;
      } while (hasMore);
    } catch (err) {
      refreshError = err.message || 'Не удалось обновить объявления Avito.';
    }
    try {
      setCatalog(await readCatalog(1));
    } catch (err) {
      refreshError = refreshError || err.message || 'Не удалось загрузить сохранённый каталог.';
    } finally {
      setError(refreshError);
      setPending(false);
    }
  }

  return (
    <>
      <div className="admin-catalog-heading"><h1>Каталог</h1><button type="button" disabled={pending} onClick={refresh}>{pending ? 'Загрузка…' : 'Обновить'}</button></div>
      <p className="muted">Сохранённые объявления Avito. При обновлении загружаются активные объявления. Они не добавляются в каталог сайта.</p>
      {error && <p className="form-error" role="alert">{error} <Link className="text-link" href="/admin/settings/api">Настройки API</Link></p>}
      {!catalog && !error && <p className="empty-state">Загрузка каталога…</p>}
      {catalog && <section className="panel admin-catalog-list" aria-busy={pending}>
        {catalog.items.length === 0 ? <p className="muted">На этой странице нет объявлений. Нажмите «Обновить», чтобы загрузить их из Avito.</p> : catalog.items.map((item) => (
          <div className="my-product" key={item.id}>
            <div className="admin-catalog-product"><div className="admin-catalog-photo">Нет фото</div><div>{item.url ? <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title} ↗</a> : <strong>{item.title}</strong>}<p>№ {item.id}{item.category ? ` · ${item.category}` : ''}</p><p>Показы за 270 дней: {item.views == null ? 'нет данных' : new Intl.NumberFormat('ru-RU').format(item.views)}</p></div></div>
            <strong>{item.price === null ? 'Цена не указана' : formatPrice(item.price)}</strong>
          </div>
        ))}
        {(catalog.page > 1 || catalog.has_more) && <div className="pagination"><button type="button" className="button-outline" disabled={pending || catalog.page === 1} onClick={() => load(catalog.page - 1)}>Назад</button><span>Страница {catalog.page}</span><button type="button" className="button-outline" disabled={pending || !catalog.has_more} onClick={() => load(catalog.page + 1)}>Далее</button></div>}
      </section>}
    </>
  );
}
