/**
 * Deterministic zero-dependency HTML & SVG sanitizer for engineering reports and charts.
 * Strips executable elements, inline event handlers, and unsafe URI schemes before DOM injection.
 */

const BLOCKED_HTML_TAGS = /<(script|iframe|object|embed|applet|form|base|meta|link|frame|frameset)\b[^>]*>[\s\S]*?<\/\1\s*>|<(script|iframe|object|embed|applet|form|base|meta|link|frame|frameset)\b[^>]*\/?>/gi;
const BLOCKED_SVG_TAGS = /<(script|iframe|object|embed|foreignObject|animate|set)\b[^>]*>[\s\S]*?<\/\1\s*>|<(script|iframe|object|embed|foreignObject|animate|set)\b[^>]*\/?>/gi;
const EVENT_HANDLER_ATTR = /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const UNSAFE_URI_ATTR = /\s+(href|xlink:href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);base64,))[^"]*"|'\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);base64,))[^']*'|\s*(?:javascript:|vbscript:)[^\s>]+)/gi;

export function sanitizeReportHtml(rawHtml: string | null | undefined): string {
  if (!rawHtml) return '';
  return String(rawHtml)
    .replace(BLOCKED_HTML_TAGS, '')
    .replace(EVENT_HANDLER_ATTR, '')
    .replace(UNSAFE_URI_ATTR, '');
}

export function sanitizeSvgMarkup(rawSvg: string | null | undefined): string {
  if (!rawSvg) return '';
  return String(rawSvg)
    .replace(BLOCKED_SVG_TAGS, '')
    .replace(EVENT_HANDLER_ATTR, '')
    .replace(UNSAFE_URI_ATTR, '');
}
