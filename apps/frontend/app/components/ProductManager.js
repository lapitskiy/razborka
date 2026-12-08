'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { formatPrice } from '../lib/products';

const empty = { title: '', description: '', price: '' };

export default function ProductManager() {
  const [products, setProducts] = useState(null);
  const [form, setForm] = useState(empty);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/products/mine', { cache: 'no-store' });
      if (!response.ok) throw new Error();
      setProducts(await response.json());
    } catch {
      setError('Не удалось загрузить объявления. Обновите страницу.');
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function save(event) {
    event.preventDefault();
    setPending(true);
    setError('');
    try {
      const response = await fetch(editing === null ? '/api/products' : `/api/products/${editing}`, {
        method: editing === null ? 'POST' : 'PUT',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify({ ...form, price: Number(form.price) }),
      });
      if (!response.ok) throw new Error();
      setForm(empty);
      setEditing(null);
      await load();
    } catch {
      setError('Не удалось сохранить объявление. Проверьте данные и попробуйте ещё раз.');
    } finally { setPending(false); }
  }

  async function remove(id) {
    if (!window.confirm('Удалить объявление?')) return;
    setPending(true);
    setError('');
    try {
      const response = await fetch(`/api/products/${id}`, { method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' } });
      if (!response.ok) throw new Error();
      if (editing === id) { setEditing(null); setForm(empty); }
      await load();
    } catch {
      setError('Не удалось удалить объявление. Попробуйте ещё раз.');
    } finally { setPending(false); }
  }

  return <div className="account-grid"><section className="panel"><h2>{editing === null ? 'Новое объявление' : 'Редактирование'}</h2><form className="product-form" onSubmit={save}>
    <label>Название<input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required maxLength={120} /></label>
    <label>Цена, ₽<input type="number" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} required min="0" max="1000000000" step="1" /></label>
    <label>Описание<textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} maxLength={2000} rows={5} /></label>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions"><button disabled={pending} type="submit">{pending ? 'Сохранение…' : editing === null ? 'Опубликовать' : 'Сохранить'}</button>{editing !== null && <button className="button-outline" type="button" onClick={() => { setEditing(null); setForm(empty); }}>Отмена</button>}</div>
  </form></section><section className="panel"><h2>Ваши объявления</h2>{products === null ? <p className="muted">{error ? 'Список недоступен.' : 'Загрузка…'}</p> : products.length === 0 ? <p className="muted">Вы ещё не добавили объявления.</p> : <div className="my-products">{products.map((product) => <article key={product.id} className="my-product"><div><Link href={`/products/${product.id}`}>{product.title}</Link><p>{formatPrice(product.price)}</p></div><div className="item-actions"><button type="button" className="button-outline" disabled={pending} onClick={() => { setEditing(product.id); setForm({ title: product.title, description: product.description, price: String(product.price) }); }}>Изменить</button><button type="button" className="button-danger" disabled={pending} onClick={() => remove(product.id)}>Удалить</button></div></article>)}</div>}</section></div>;
}
