import Link from 'next/link';
import { redirect } from 'next/navigation';
import LoginForm from '../components/LoginForm';
import SiteHeader from '../components/SiteHeader';
import { getSession } from '../lib/session';

export default async function LoginPage() {
  if (await getSession()) redirect('/account/products');
  return <><SiteHeader /><main className="login-page"><div><Link className="text-link" href="/">← В каталог</Link><LoginForm /></div></main></>;
}
