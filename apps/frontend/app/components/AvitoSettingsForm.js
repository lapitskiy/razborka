'use client';

import { useEffect, useState } from 'react';

const endpoint = '/api/admin/settings/avito';

export default function AvitoSettingsForm() {
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [configured, setConfigured] = useState(false);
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
        const data = await response.json();
        setClientId(data.client_id);
        setConfigured(data.configured);
      } catch (err) {
        if (err.name !== 'AbortError') setError('Не удалось загрузить настройки. Обновите страницу.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    load();
    return () => controller.abort();
  }, []);

  async function save(event) {
    event.preventDefault();
    setPending(true); setError(''); setMessage('');
    try {
      const response = await fetch(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' }, body: JSON.stringify({ client_id: clientId, client_secret: secret }) });
      if (response.status === 503) throw new Error('Сервис временно недоступен.');
      if (!response.ok) throw new Error('Не удалось сохранить настройки. Проверьте данные и доступ.');
      const data = await response.json();
      setClientId(data.client_id); setConfigured(true); setSecret(''); setMessage('Настройки сохранены.');
    } catch (err) { setError(err.message || 'Сервис временно недоступен.'); }
    finally { setPending(false); }
  }

  async function remove() {
    if (!window.confirm('Удалить настройки Avito API?')) return;
    setPending(true); setError(''); setMessage('');
    try {
      const response = await fetch(endpoint, { method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' } });
      if (!response.ok) throw new Error();
      setClientId(''); setSecret(''); setConfigured(false); setMessage('Настройки удалены.');
    } catch { setError('Не удалось удалить настройки. Попробуйте ещё раз.'); }
    finally { setPending(false); }
  }

  if (loading) return <p className="muted">Загрузка…</p>;
  return <form className="product-form" onSubmit={save}>
    <p className="muted">{configured ? 'Учётные данные сохранены. Для изменения введите оба поля заново.' : 'Учётные данные ещё не сохранены.'}</p>
    <label>Client ID<input autoComplete="off" value={clientId} onChange={(event) => setClientId(event.target.value)} required maxLength={255} /></label>
    <label>Client Secret<input type="password" autoComplete="new-password" value={secret} onChange={(event) => setSecret(event.target.value)} required maxLength={1024} /></label>
    {error && <p className="form-error" role="alert">{error}</p>}
    {message && <p className="form-success" role="status">{message}</p>}
    <div className="form-actions"><button disabled={pending} type="submit">{pending ? 'Сохранение…' : 'Сохранить'}</button>{configured && <button type="button" className="button-danger" disabled={pending} onClick={remove}>Удалить настройки</button>}</div>
  </form>;
}
