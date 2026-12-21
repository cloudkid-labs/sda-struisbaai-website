import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { LanguageProvider, useLanguage } from '../src/context/LanguageContext.tsx';

test('site locale adapter server-renders Afrikaans through the existing hook contract', () => {
  function LocaleProbe() {
    const { lang, setLang } = useLanguage();
    assert.equal(typeof setLang, 'function');
    return createElement('p', { lang }, lang === 'af' ? 'Welkom' : 'Welcome');
  }
  assert.equal(renderToString(createElement(LanguageProvider, null, createElement(LocaleProbe))), '<p lang="af">Welkom</p>');
});
