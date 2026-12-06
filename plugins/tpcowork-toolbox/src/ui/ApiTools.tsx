import * as React from 'react'
import type { ApiToolItem, Catalog } from '../contracts/index.ts'
import type { Load } from '../client/model.ts'
import { LoadNotice, type SectionProps } from './shared.tsx'
import { SectionLayout } from './layout.tsx'

export function ApiTools({ load, available, t, query }: SectionProps & { load: Load<Catalog<ApiToolItem>>; available: boolean }) {
  const items = load.value?.items ?? []
  const keyword = query.trim().toLowerCase()
  const rows = keyword
    ? items.filter(item =>
      item.displayName.toLowerCase().includes(keyword)
      || item.name.toLowerCase().includes(keyword)
      || item.description.toLowerCase().includes(keyword),
    )
    : items

  return <SectionLayout>
    <LoadNotice load={load} available={available} empty={!items.length} t={t} />
    {load.value && !load.value.complete && <p role="alert">{t('incomplete')}</p>}
    {!!items.length && !rows.length && <p className="tp-toolbox-empty">{t('noMatches')}</p>}
    <div className="tp-toolbox-grid">{rows.map(item => <article className="tp-toolbox-card" key={item.id}>
      <div className="tp-toolbox-card-body">
        <header>
          <h3 className="tp-capability-heading"><span>{item.displayName}</span></h3>
          <span className="tp-toolbox-badge" data-state={item.status === 'ready' ? 'ready' : 'error'}>
            {t(item.status === 'ready' ? 'ready' : 'apiToolConflict')}
          </span>
        </header>
        <p className="tp-toolbox-card-description">{item.description || item.name}</p>
        <p className="tp-toolbox-card-description">{t('identifier')}: {item.name}</p>
      </div>
    </article>)}</div>
  </SectionLayout>
}

