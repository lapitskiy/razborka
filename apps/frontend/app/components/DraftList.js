import DraftPhotos from './DraftPhotos';

export default function DraftList({ drafts, page }) {

  return (
    <>
      <h1>Черновики</h1>
      <p>Товары, отправленные из приложения. Они ещё не опубликованы.</p>
      {!drafts && <p role="alert">Не удалось загрузить черновики. Обновите страницу или попробуйте позже.</p>}
      {drafts && (
        <>
          {drafts.items.length === 0 && <div className="empty-state">Черновиков пока нет.</div>}
          {drafts.items.map((draft) => (
            <article className="panel draft-card" key={draft.id}>
              <h2>{draft.title.trim() || 'Без названия'}</h2>
              <p>№ {draft.id} · {new Date(draft.created_at).toLocaleString('ru-RU')}</p>
              {draft.car && <p><strong>Автомобиль:</strong> {draft.car}</p>}
              {draft.price !== null && <p><strong>Цена:</strong> {draft.price} ₽</p>}
              {draft.description && <p className="draft-description"><strong>Описание:</strong> {draft.description}</p>}
              {draft.photos.length > 0 && <DraftPhotos draftId={draft.id} photos={draft.photos} markedPhotos={draft.marked_photos || []} />}
            </article>
          ))}
          <div className="pagination">
            {page > 1 && <a className="button button-outline" href={`/admin/drafts?page=${page - 1}`}>Назад</a>}
            <span>Страница {page}</span>
            {drafts.has_more && <a className="button button-outline" href={`/admin/drafts?page=${page + 1}`}>Далее</a>}
          </div>
        </>
      )}
    </>
  );
}
