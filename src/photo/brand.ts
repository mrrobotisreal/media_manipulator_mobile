// DO NOT EDIT. Copied from media-manipulator-ui lib/photo/brand.ts by scripts/sync-photo-fixtures.mjs
// (npm run photo:sync). The web repo is the source of the model and the math (ADR MA-0010);
// it is type-checked and linted there, under its own settings (eslint.config.js ignores these).
// @ts-nocheck
/**
 * The user-facing brand of the photo editor (design `docs/design/PHOTO_EDITOR.md`
 * §2, ticket MM97 decision 1). Every code identifier says `photo`; UI copy
 * interpolates this constant into the i18n strings. The brand is swappable:
 * change it here and in the i18n JSON.
 *
 * This is the ONLY place the brand word may appear as a string literal outside
 * the i18n JSON (`brand.test.ts` enforces it).
 */
export const PHOTO_BRAND = 'Aperture';
