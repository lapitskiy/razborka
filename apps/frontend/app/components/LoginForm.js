'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

export default function LoginForm() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  async function onSubmit(event) {
    event.preventDefault();
    setPending(true);
    setError('');
    const form = new FormData(event.currentTarget);

    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify({
          username: form.get('username'),
          password: form.get('password'),
        }),
      });
      if (response.ok) {
        router.replace('/account/products');
        router.refresh();
        return;
      }
      setError(response.status === 401 ? 'Неверный логин или пароль' : 'Сервис временно недоступен');
    } catch {
      setError('Сервис временно недоступен');
    }
    setPending(false);
  }

  return (
    <form className="login-form" method="post" onSubmit={onSubmit}>
      <h1>Вход</h1>
      <label>
        Логин
        <input name="username" autoComplete="username" required maxLength={100} />
      </label>
      <label>
        Пароль
        <input name="password" type="password" autoComplete="current-password" required maxLength={200} />
      </label>
      {error && <p className="form-error">{error}</p>}
      <button type="submit" disabled={pending}>
        {pending ? 'Вход...' : 'Войти'}
      </button>
    </form>
  );
}
