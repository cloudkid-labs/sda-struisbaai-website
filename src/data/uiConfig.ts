export const UI_CONFIG = {
  visibility: {
    'home.this-week': false,
    'home.first-visit.children': false,
    'home.visit-map.attribution-note': false,
    // The gallery section is declared in churchSite.ts; this key hides it
    // without touching the section list.
    'home.photo-galleries': true,
  },
} as const;
