import AvitoSettingsForm from '../../../components/AvitoSettingsForm';

export default function ApiSettingsPage() {
  return <><h1>Настройки API</h1><section className="panel settings-panel"><h2>Avito API</h2><p className="muted">Укажите учётные данные приложения Avito для загрузки объявлений в разделе «Каталог».</p><AvitoSettingsForm /></section></>;
}
