import './globals.css';

export const metadata = {
  title: 'Автозапчасти',
  description: 'Платформа для продажи автомобилей и запчастей',
};

export default function RootLayout({ children }) {
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
