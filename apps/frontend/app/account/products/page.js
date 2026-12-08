import { redirect } from 'next/navigation';
import SiteHeader from '../../components/SiteHeader';
import ProductManager from '../../components/ProductManager';
import { getSession } from '../../lib/session';

export default async function MyProducts() {
  const session = await getSession();
  if (!session) redirect('/login');
  return <><SiteHeader /><main className="container account"><p className="eyebrow">ЛИЧНЫЙ КАБИНЕТ</p><h1>Мои объявления</h1><p className="muted">Добавляйте и редактируйте свои запчасти.</p><ProductManager /></main></>;
}
