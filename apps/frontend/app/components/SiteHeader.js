import Link from 'next/link';
import { getSession } from '../lib/session';
import LogoutButton from './LogoutButton';

export default async function SiteHeader() {
  const session = await getSession();
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <Link href="/" className="brand"><span className="brand-mark">Р</span>Разборка<span className="brand-dot">.</span></Link>
        <nav className="site-nav" aria-label="Основная навигация">
          <Link href="/">Каталог</Link>
          {session && <Link href="/account/products">Мои объявления</Link>}
          {session?.role === 'admin' && <Link href="/admin">Админка</Link>}
        </nav>
        <div className="header-actions">
          {session ? <LogoutButton /> : <Link className="button button-outline" href="/login">Войти</Link>}
          <Link className="button button-primary" href={session ? '/account/products' : '/login'}>Подать объявление</Link>
        </div>
      </div>
    </header>
  );
}
