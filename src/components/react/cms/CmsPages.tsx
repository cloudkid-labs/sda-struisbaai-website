import { CmsEditorProvider, CmsPages as SharedEditor } from '@cloudkid-labs/sda-church-site-core/site-cms-editors';
import { useLanguage } from '../../../context/LanguageContext';
import { cmsCopy } from '../../../data/cmsCopy';
import { cmsApi } from './ui';
import { isValidSlug } from '../../../lib/cms/validate';
export { PREVIEW_STORAGE_PREFIX } from '@cloudkid-labs/sda-church-site-core/site-cms-editors';


export function CmsPages(props: { initialSlug?: string | null }) {
  const { lang } = useLanguage();
  return <CmsEditorProvider adapter={{ lang, copy: cmsCopy[lang], cmsApi, validateSlug: isValidSlug, canDeletePages: false, hasLoadErrorDialog: false }}>
    <SharedEditor {...props} />
  </CmsEditorProvider>;
}
