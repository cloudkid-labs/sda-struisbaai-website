import { CmsEditorProvider, CmsHeads as SharedEditor } from '@cloudkid-labs/sda-church-site-core/site-cms-editors';
import { useLanguage } from '../../../context/LanguageContext';
import { cmsCopy } from '../../../data/cmsCopy';
import { cmsApi } from './ui';
import { cdnImageUrl, headshotFallbackFor } from '../../../lib/cdnImage';
import { Card } from '../AboutCarousel';


export function CmsHeads() {
  const { lang } = useLanguage();
  return <CmsEditorProvider adapter={{ lang, copy: cmsCopy[lang], cmsApi, cdnImageUrl, headshotFallbackFor, renderHeadCard: Card, headNamePlaceholder: 'Naam / Name, bv. Jaco van Niekerk' }}>
    <SharedEditor />
  </CmsEditorProvider>;
}
