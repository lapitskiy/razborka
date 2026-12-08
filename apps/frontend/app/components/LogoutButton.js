'use client';

import { useRouter } from 'next/navigation';

export default function LogoutButton() {
  const router = useRouter();

  async function logout() {
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST', headers: { 'x-requested-with': 'XMLHttpRequest' } });
      if (!response.ok) throw new Error();
      router.replace('/');
      router.refresh();
    } catch {
      window.alert('Не удалось выйти. Попробуйте ещё раз.');
    }
  }

  return (
    <button type="button" className="logout" onClick={logout}>
      Выйти
    </button>
  );
}
