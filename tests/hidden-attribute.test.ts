/**
 * The `hidden` attribute must beat component `display` rules site-wide.
 * Regression: on 2026-11-28 the door scanner's full-screen result layer
 * (`.result-screen { display: grid }`) ignored `hidden`, covered the page and
 * swallowed every tap, so the camera could never start on a real phone.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('hidden attribute', () => {
  it('base.css forces [hidden] to display none with !important', () => {
    const css = readFileSync(join(process.cwd(), 'src', 'styles', 'base.css'), 'utf8');
    expect(css).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  });
});
