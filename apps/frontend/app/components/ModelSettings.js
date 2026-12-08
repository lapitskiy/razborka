'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

const endpoint = '/api/admin/settings/models';
const routersEndpoint = '/api/admin/settings/routers';
const empty = () => ({ public_id: '', name: '', router_id: '', upstream: '', flex: false, active: true });

export default function ModelSettings() {
  const [models, setModels] = useState([]);
  const [routers, setRouters] = useState([]);
  const [form, setForm] = useState(empty);
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const responses = await Promise.all([endpoint, routersEndpoint].map(url => fetch(url, { cache: 'no-store', signal: controller.signal })));
        if (responses.some(response => !response.ok)) throw new Error();
        const [modelsData, routersData] = await Promise.all(responses.map(response => response.json()));
        setModels(modelsData); setRouters(routersData);
      } catch (err) {
        if (err.name !== 'AbortError') { setLoadFailed(true); setError('Не удалось загрузить модели. Обновите страницу.'); }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    load();
    return () => controller.abort();
  }, []);

  function change(field, value) { setForm(current => ({ ...current, [field]: value })); }
  function reset() { setForm(empty()); setEditing(null); }
  function chooseRouter(value) {
    const selected = routers.find(item => String(item.id) === value);
    setForm(current => ({ ...current, router_id: value, ...(editing === null && selected ? { upstream: selected.model, flex: selected.flex } : {}) }));
  }

  async function save(event) {
    event.preventDefault();
    setPending(true); setError(''); setMessage('');
    try {
      const response = await fetch(editing === null ? endpoint : `${endpoint}/${editing}`, {
        method: editing === null ? 'POST' : 'PUT',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify({ ...form, router_id: Number(form.router_id) }),
      });
      if (response.status === 409) throw new Error('Модель с таким идентификатором уже существует.');
      if (!response.ok) throw new Error('Не удалось сохранить модель. Проверьте данные и выбранный роутер.');
      const saved = await response.json();
      setModels(current => editing === null ? [...current, saved] : current.map(item => item.id === saved.id ? saved : item));
      reset(); setMessage('Модель сохранена.');
    } catch (err) { setError(err.message || 'Сервис временно недоступен.'); }
    finally { setPending(false); }
  }

  async function remove(id) {
    if (!window.confirm('Удалить модель?')) return;
    setPending(true); setError(''); setMessage('');
    try {
      const response = await fetch(`${endpoint}/${id}`, { method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' } });
      if (!response.ok) throw new Error();
      setModels(current => current.filter(item => item.id !== id));
      if (editing === id) reset();
      setMessage('Модель удалена.');
    } catch { setError('Не удалось удалить модель. Попробуйте ещё раз.'); }
    finally { setPending(false); }
  }

  if (loading) return <p className="muted">Загрузка…</p>;
  if (loadFailed) return <p className="form-error" role="alert">{error}</p>;
  return <>
    {models.length === 0 ? <p className="muted">Модели пока не добавлены.</p> : models.map(item => <div key={item.id}>
      <h3>{item.name}</h3><p className="muted">{item.public_id} · {routers.find(router => router.id === item.router_id)?.name || item.router_name} · {item.upstream} · {item.flex ? 'Flex' : 'Стандартный режим'} · {item.active ? 'Активна' : 'Отключена'}</p>
      <div className="form-actions"><button type="button" disabled={pending} onClick={() => { setEditing(item.id); setForm({ public_id: item.public_id, name: item.name, router_id: String(item.router_id), upstream: item.upstream, flex: item.flex, active: item.active }); setError(''); setMessage(''); }}>Изменить</button><button type="button" className="button-danger" disabled={pending} onClick={() => remove(item.id)}>Удалить</button></div>
    </div>)}
    {routers.length === 0 && <p className="muted">Сначала добавьте <Link className="text-link" href="/admin/settings/routers">роутер</Link>.</p>}
    <form className="product-form" onSubmit={save}>
      <h3>{editing === null ? 'Добавить модель' : 'Изменить модель'}</h3>
      <label>Название<input value={form.name} onChange={event => change('name', event.target.value)} required maxLength={100} /></label>
      <label>Идентификатор<input value={form.public_id} onChange={event => change('public_id', event.target.value)} placeholder="my-model" required maxLength={100} pattern="[a-zA-Z0-9][a-zA-Z0-9._-]*" /></label>
      <label>Роутер<select value={form.router_id} onChange={event => chooseRouter(event.target.value)} required><option value="">Выберите роутер</option>{routers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Модель OpenRouter<input value={form.upstream} onChange={event => change('upstream', event.target.value)} placeholder="openai/gpt-4o-mini" required maxLength={255} /></label>
      <label>Режим<select value={form.flex ? 'flex' : 'standard'} onChange={event => change('flex', event.target.value === 'flex')}><option value="standard">Стандартный</option><option value="flex">Flex</option></select></label>
      <label>Состояние<select value={form.active ? 'active' : 'inactive'} onChange={event => change('active', event.target.value === 'active')}><option value="active">Активна</option><option value="inactive">Отключена</option></select></label>
      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p className="form-success" role="status">{message}</p>}
      <div className="form-actions"><button type="submit" disabled={pending || routers.length === 0}>{pending ? 'Сохранение…' : 'Сохранить'}</button>{editing !== null && <button type="button" disabled={pending} onClick={reset}>Отмена</button>}</div>
    </form>
  </>;
}
