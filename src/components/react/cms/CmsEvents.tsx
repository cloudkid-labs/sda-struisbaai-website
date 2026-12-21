import { CmsEditorProvider, CmsEvents as SharedEditor } from '@cloudkid-labs/sda-church-site-core/site-cms-editors';
import { useLanguage } from '../../../context/LanguageContext';
import { cmsCopy } from '../../../data/cmsCopy';
import { cmsApi } from './ui';
import { slugify } from '../../../lib/cms/seed';
import { STATIC_PAGE_SLUGS } from '../../../lib/cms/validate';
import { timeRange } from '../../../lib/cms/time';
import { eventLabel, WeekCard } from '../ThisWeek';
const labels: Record<string, string> = {
  youth: 'Jeug · Youth', 'blood-bank': 'Bloedbank · Blood Bank', connect: 'Verbind · Connect',
  'bible-studies': 'Bybelstudies · Bible Studies', giving: 'Skenk · Giving',
  beliefs: 'Wat Ons Glo · Beliefs', map: 'Kaart · Map',
};

export function CmsEvents(props: { onOpenPage?: (slug: string) => void }) {
  const { lang } = useLanguage();
  return <CmsEditorProvider adapter={{ lang, copy: cmsCopy[lang], cmsApi, slugify, timeRange, eventLabel, WeekCard, staticPages: [...STATIC_PAGE_SLUGS].map(slug => ({ slug, label: labels[slug] ?? slug })) }}>
    <SharedEditor {...props} />
  </CmsEditorProvider>;
}
