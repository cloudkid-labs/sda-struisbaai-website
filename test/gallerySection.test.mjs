import assert from 'node:assert/strict';
import test from 'node:test';
import { CHURCH_SITE } from '../src/data/churchSite.ts';
import { UI_CONFIG } from '../src/data/uiConfig.ts';
import { GALLERY_SECTION_ENABLED, gallerySectionEnabled } from '../src/data/gallerySection.ts';

test('Photo Galleries is a configurable home section, not a hardcoded block', () => {
  assert.equal(GALLERY_SECTION_ENABLED, true);
  assert.equal(gallerySectionEnabled(CHURCH_SITE, UI_CONFIG), true);
  assert.equal(
    gallerySectionEnabled(CHURCH_SITE, { visibility: { 'home.photo-galleries': false } }),
    false,
    'a visibility key hides it',
  );
  assert.equal(
    gallerySectionEnabled({ ...CHURCH_SITE, sections: [] }, UI_CONFIG),
    false,
    'removing the section entry hides it',
  );
  assert.equal(
    gallerySectionEnabled({ ...CHURCH_SITE, sections: CHURCH_SITE.sections.map((s) => s.id === 'photo-galleries' ? { ...s, enabled: false } : s) }, UI_CONFIG),
    false,
    'enabled: false hides it',
  );
});
