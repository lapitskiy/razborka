'use client';

import { useEffect, useState } from 'react';

const endpoint = '/api/admin/settings/routers';
const empty = () => ({ name: '', base_url: 'https://openrouter.ai/api/v1', model: '', flex: false, api_key: '' });

export default function RouterSettings() {
  const [routers, setRouters] = useState([]);
  const [form, setForm] = useState(empty);
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error();
        setRouters(await response.json());
      } catch (err) {
        if (err.name !== 'AbortError') setError('Не удалось загрузить роутеры. Обновите страницу.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    load();
    return () => controller.abort();
  }, []);

  function change(field, value) { setForm(current => ({ ...current, [field]: value })); }
  function reset() { setForm(empty()); setEditing(null); }

  async function save(event) {
    event.preventDefault();
    setPending(true); setError(''); setMessage('');
    try {
      const body = { ...form, api_key: form.api_key || null };
      const response = await fetch(editing === null ? endpoint : `${endpoint}/${editing}`, {
        method: editing === null ? 'POST' : 'PUT',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error('Не удалось сохранить роутер. Проверьте данные и доступ.');
      const saved = await response.json();
      setRouters(current => editing === null ? [...current, saved] : current.map(item => item.id === saved.id ? saved : item));
      reset(); setMessage('Роутер сохранён.');
    } catch (err) { setError(err.message || 'Сервис временно недоступен.'); }
    finally { setPending(false); }
  }

  async function remove(id) {
    if (!window.confirm('Удалить роутер?')) return;
    setPending(true); setError(''); setMessage('');
    try {
      const response = await fetch(`${endpoint}/${id}`, { method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' } });
      if (response.status === 409) throw new Error('Роутер используется моделями. Сначала удалите их или выберите другой роутер.');
      if (!response.ok) throw new Error('Не удалось удалить роутер. Попробуйте ещё раз.');
      setRouters(current => current.filter(item => item.id !== id));
      if (editing === id) reset();
      setMessage('Роутер удалён.');
    } catch (err) { setError(err.message || 'Не удалось удалить роутер. Попробуйте ещё раз.'); }
    finally { setPending(false); }
  }

  if (loading) return <p className="muted">Загрузка…</p>;
  return <>
    {routers.length === 0 ? <p className="muted">Роутеры пока не добавлены.</p> : routers.map(item => <div key={item.id}>
      <h3>{item.name}</h3><p className="muted">{item.model} · {item.flex ? 'Flex' : 'Стандартный режим'}</p>
      <div className="form-actions"><button type="button" disabled={pending} onClick={() => { setEditing(item.id); setForm({ ...item, api_key: '' }); setError(''); setMessage(''); }}>Изменить</button><button type="button" className="button-danger" disabled={pending} onClick={() => remove(item.id)}>Удалить</button></div>
    </div>)}
    <form className="product-form" onSubmit={save}>
      <h3>{editing === null ? 'Добавить роутер' : 'Изменить роутер'}</h3>
      <label>Название<input value={form.name} onChange={event => change('name', event.target.value)} required maxLength={100} /></label>
      <label>Адрес OpenRouter API<input type="url" value={form.base_url} onChange={event => change('base_url', event.target.value)} required maxLength={512} /></label>
      <label>Модель<input value={form.model} onChange={event => change('model', event.target.value)} placeholder="openai/gpt-4o-mini" required maxLength={255} /></label>
      <label>Режим<select value={form.flex ? 'flex' : 'standard'} onChange={event => change('flex', event.target.value === 'flex')}><option value="standard">Стандартный</option><option value="flex">Flex</option></select></label>
      <label>API-ключ{editing !== null && ' (оставьте пустым, чтобы сохранить текущий)'}<input type="password" autoComplete="new-password" value={form.api_key} onChange={event => change('api_key', event.target.value)} required={editing === null} maxLength={1024} /></label>
      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p className="form-success" role="status">{message}</p>}
      <div className="form-actions"><button type="submit" disabled={pending}>{pending ? 'Сохранение…' : 'Сохранить'}</button>{editing !== null && <button type="button" disabled={pending} onClick={reset}>Отмена</button>}</div>
    </form>
  </>;
}
