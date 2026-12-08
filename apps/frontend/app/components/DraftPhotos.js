'use client';

import { useRef, useState } from 'react';

const photoLabels = ['Спереди', 'Сзади', 'Слева', 'Справа', 'Снизу', 'Сверху', 'Маркировка', 'Дополнительное фото 1', 'Дополнительное фото 2', 'Дополнительное фото 3', 'Дополнительное фото 4'];

export default function DraftPhotos({ draftId, photos, markedPhotos }) {
  const dialogRef = useRef(null);
  const [selected, setSelected] = useState(null);

  function openPhoto(event, src, label) {
    event.preventDefault();
    setSelected({ src, label });
    dialogRef.current.showModal();
  }

  function renderPhoto(src, label) {
    return (
      <figure>
        <a href={src} onClick={(event) => openPhoto(event, src, label)} aria-label={`Открыть фото: ${label}`}>
          <img src={src} alt={label} loading="lazy" />
        </a>
        <figcaption>{label}</figcaption>
      </figure>
    );
  }

  return (
    <>
      <div className="draft-photos">
        {photos.map((slot) => {
          const src = `/api/admin/drafts/${draftId}/photos/${slot}`;
          const label = photoLabels[slot];
          return (
            <div key={slot}>
              {renderPhoto(src, label)}
              {markedPhotos.includes(slot) && renderPhoto(`${src}/marked`, `${label} — дефекты`)}
            </div>
          );
        })}
      </div>
      <dialog className="draft-photo-dialog" ref={dialogRef} aria-label={selected?.label || 'Просмотр фото'} onClick={(event) => {
        if (event.target === event.currentTarget) dialogRef.current.close();
      }}>
        <button className="draft-photo-close" type="button" onClick={() => dialogRef.current.close()} aria-label="Закрыть фото">×</button>
        {selected && <img src={selected.src} alt={selected.label} />}
      </dialog>
    </>
  );
}
