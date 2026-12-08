'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ADMIN_SECTIONS } from '../lib/admin-sections';

export default function AdminNav() {
  const pathname = usePathname();

  return (
    <nav>
      <ul>
        {ADMIN_SECTIONS.map((item) => (
          <li key={item.href}>
            <Link href={item.href} className={pathname === item.href ? 'active' : undefined}>
              {item.label}
            </Link>
          </li>
        ))}
        <li className="admin-nav-group">
          <span>Настройки</span>
          <ul>
            <li><Link href="/admin/settings/api" className={pathname === '/admin/settings/api' ? 'active' : undefined}>API</Link></li>
            <li><Link href="/admin/settings/routers" className={pathname === '/admin/settings/routers' ? 'active' : undefined}>Роутеры</Link></li>
            <li><Link href="/admin/settings/models" className={pathname === '/admin/settings/models' ? 'active' : undefined}>Модели</Link></li>
          </ul>
        </li>
        </ul>
        </nav>
  );
}
