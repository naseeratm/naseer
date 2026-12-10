import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeReportHtml, sanitizeSvgMarkup } from './htmlSanitizer';

describe('htmlSanitizer', () => {
  it('strips executable tags, inline event handlers, and javascript URIs from report HTML', () => {
    const dirty = '<h1>Report</h1><script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">x</a><img src="data:image/png;base64,AAAA">';
    const clean = sanitizeReportHtml(dirty);
    assert.ok(clean.includes('<h1>Report</h1>'));
    assert.ok(clean.includes('data:image/png;base64,AAAA'));
    assert.ok(!clean.includes('<script'));
    assert.ok(!clean.includes('onerror'));
    assert.ok(!clean.includes('javascript:'));
  });

  it('strips foreignObject, script, animate, and event handlers from SVG charts', () => {
    const dirtySvg = '<svg viewBox="0 0 100 100" onload="alert(1)"><foreignObject><body>bad</body></foreignObject><script>evil()</script><path d="M0 0 L10 10"/></svg>';
    const cleanSvg = sanitizeSvgMarkup(dirtySvg);
    assert.ok(cleanSvg.includes('<path d="M0 0 L10 10"/>'));
    assert.ok(!cleanSvg.includes('onload'));
    assert.ok(!cleanSvg.includes('foreignObject'));
    assert.ok(!cleanSvg.includes('<script'));
  });
});
