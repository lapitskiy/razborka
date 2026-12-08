import Link from 'next/link';
import { redirect } from 'next/navigation';
import AdminNav from '../components/AdminNav';
import LogoutButton from '../components/LogoutButton';
import { getSession } from '../lib/session';

export default async function AdminLayout({ children }) {
  const session = await getSession();
  if (session?.role !== 'admin') redirect('/login');

  return (
    <div className="admin">
      <aside className="admin-sidebar">
        <Link href="/" className="admin-brand">Разборка<span className="brand-dot">.</span></Link>
        <p className="eyebrow">АДМИН-ПАНЕЛЬ</p>
        <AdminNav />
        <LogoutButton />
      </aside>
      <section className="admin-content"><header className="admin-topbar"><span>Панель администратора</span><Link href="/">На сайт ↗</Link></header><div className="admin-main">{children}</div></section>
    </div>
  );
}
