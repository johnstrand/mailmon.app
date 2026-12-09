export interface InlineAttachment {
  id: string
  name: string
  contentType: string
  contentId?: string | null
  contentLocation?: string | null
  contentBytes?: string | null
  isInline: boolean
  size?: number
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif'
}

const NON_RELATIVE_URL_RE = /^(?:https?:|data:|blob:|cid:|\/\/|\/|#)/i

function stripAngleBrackets(value: string): string {
  return value.replace(/^<+|>+$/g, '')
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&#0*64;|&#x0*40;/gi, '@')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

/** Normalize a Content-ID or attachment identifier for reliable case-insensitive matching. */
export function normalizeContentId(raw: string): string {
  let normalized = decodeBasicHtmlEntities(raw.trim())
  normalized = stripAngleBrackets(normalized)
  try {
    normalized = decodeURIComponent(normalized)
  } catch {
    // Keep the original string when percent-encoding is malformed
  }
  return stripAngleBrackets(normalized).trim().toLowerCase()
}

/** Resolve a MIME type from an attachment's contentType, falling back to filename extension. */
export function resolveMimeType(
  contentType: string | null | undefined,
  filename?: string | null
): string {
  const baseType = (contentType ?? '').split(';')[0].trim().toLowerCase()
  if (baseType && baseType !== 'application/octet-stream') {
    return baseType
  }

  if (filename) {
    const dotIndex = filename.lastIndexOf('.')
    if (dotIndex !== -1) {
      const ext = filename.slice(dotIndex).toLowerCase()
      const inferred = MIME_BY_EXTENSION[ext]
      if (inferred) return inferred
    }
  }

  return 'application/octet-stream'
}

/** Return true when HTML references inline cid: images or relative image paths. */
export function needsAttachmentResolution(html: string): boolean {
  if (/cid:/i.test(html)) return true
  return /<img\b[^>]*\bsrc\s*=\s*(?:"(?!(?:https?:|data:|blob:|cid:|\/\/|\/|#))[^"]+"|'(?!(?:https?:|data:|blob:|cid:|\/\/|\/|#))[^']+'|(?!(?:https?:|data:|blob:|cid:|\/\/|\/|#|"|'))[^\s>]+)/i.test(
    html
  )
}

function addFallbackEntry(map: Map<string, string>, key: string, dataUri: string): void {
  if (key && !map.has(key)) {
    map.set(key, dataUri)
  }
}

/** Replace cid: references and relative contentLocation/name paths with inline data URIs. */
export function replaceInlineImages(html: string, attachments: InlineAttachment[]): string {
  if (attachments.length === 0) return html

  const primaryMap = new Map<string, string>()
  const fallbackMap = new Map<string, string>()

  for (const att of attachments) {
    if (!att.contentBytes) continue
    const mime = resolveMimeType(att.contentType, att.name)
    const cleanBase64 = att.contentBytes.replace(/\s+/g, '')
    if (!cleanBase64) continue
    const dataUri = `data:${mime};base64,${cleanBase64}`

    if (att.contentId) {
      const cidKey = normalizeContentId(att.contentId)
      if (cidKey) {
        primaryMap.set(cidKey, dataUri)
        const atIdx = cidKey.indexOf('@')
        if (atIdx > 0) {
          addFallbackEntry(fallbackMap, cidKey.slice(0, atIdx), dataUri)
        }
      }
    }

    if (att.contentLocation) {
      addFallbackEntry(fallbackMap, normalizeContentId(att.contentLocation), dataUri)
    }

    if (att.name) {
      addFallbackEntry(fallbackMap, normalizeContentId(att.name), dataUri)
    }
  }

  if (primaryMap.size === 0 && fallbackMap.size === 0) return html

  let result = html.replace(/cid:([^"'\s<>)]+)/gi, (match, rawCid: string) => {
    const key = normalizeContentId(rawCid)
    const direct = primaryMap.get(key) ?? fallbackMap.get(key)
    if (direct) return direct

    const atIdx = key.indexOf('@')
    if (atIdx > 0) {
      const prefixMatch = fallbackMap.get(key.slice(0, atIdx))
      if (prefixMatch) return prefixMatch
    }

    return match
  })

  result = result.replace(
    /(\s(?:src|background)\s*=\s*)(["'])([^"']+)\2/gi,
    (match, prefix: string, quote: string, url: string) => {
      const trimmed = url.trim()
      if (!trimmed || NON_RELATIVE_URL_RE.test(trimmed)) return match
      const dataUri = fallbackMap.get(normalizeContentId(trimmed))
      return dataUri ? `${prefix}${quote}${dataUri}${quote}` : match
    }
  )

  return result
}

/** Rewrite protocol-relative URLs to https: and inject base/referrer meta tags for srcDoc. */
export function normalizeEmailHtml(html: string): string {
  let normalized = html.replace(
    /(\s(?:src|background|poster)\s*=\s*)(?:(["'])\/\/(?!\/)([^"']*)\2|\/\/(?!\/)([^\s>]+))/gi,
    (
      _match,
      prefix: string,
      quote: string | undefined,
      quotedPath: string | undefined,
      unquotedPath: string | undefined
    ) => {
      if (quote !== undefined && quotedPath !== undefined) {
        return `${prefix}${quote}https://${quotedPath}${quote}`
      }
      return `${prefix}https://${unquotedPath ?? ''}`
    }
  )

  normalized = normalized.replace(
    /(\ssrcset\s*=\s*)(["'])([^"']+)\2/gi,
    (_match, prefix: string, quote: string, value: string) => {
      const rewritten = value
        .split(',')
        .map((candidate) => candidate.replace(/^(\s*)\/\/(?!\/)/, '$1https://'))
        .join(',')
      return `${prefix}${quote}${rewritten}${quote}`
    }
  )

  normalized = normalized.replace(
    /url\(\s*(["']?)\/\/(?!\/)([^)"']+)\1\s*\)/gi,
    (_match, quote: string, path: string) => `url(${quote}https://${path}${quote})`
  )

  const headTags = '<base target="_blank"><meta name="referrer" content="no-referrer">'
  if (/<head[\s>]/i.test(normalized)) {
    return normalized.replace(/<head([^>]*)>/i, `<head$1>${headTags}`)
  }
  return `${headTags}${normalized}`
}
