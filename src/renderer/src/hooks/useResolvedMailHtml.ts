import { useEffect, useMemo, useState } from 'react'
import { getAccessToken } from '../graphClient'
import { graphBatch, type BatchRequest } from '../graphBatch'
import { withRetry } from '../utils/retry'
import {
  needsAttachmentResolution,
  normalizeEmailHtml,
  replaceInlineImages,
  type InlineAttachment
} from '../utils/mailHtml'
import type { MailMessage } from '../types/mail'

const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0'
const MAX_CACHE_ENTRIES = 50
const MAX_METADATA_PAGES = 10
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024
const DIRECT_FETCH_THRESHOLD_BYTES = 1_000_000
const MAX_BATCH_ITEMS = 20
const MAX_BATCH_PAYLOAD_BYTES = 1_500_000

interface AttachmentMetadata {
  '@odata.type'?: string
  id: string
  name: string
  contentType: string
  isInline: boolean
  size?: number
}

interface AttachmentListResponse {
  value?: AttachmentMetadata[]
  '@odata.nextLink'?: string
}

interface GraphHttpError extends Error {
  status: number
  headers: Record<string, string>
}

const attachmentCache = new Map<string, InlineAttachment[]>()

function setCachedAttachments(messageId: string, attachments: InlineAttachment[]): void {
  if (attachmentCache.has(messageId)) {
    attachmentCache.delete(messageId)
  } else if (attachmentCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = attachmentCache.keys().next().value
    if (oldestKey !== undefined) {
      attachmentCache.delete(oldestKey)
    }
  }
  attachmentCache.set(messageId, attachments)
}

function createGraphHttpError(status: number, headers: Headers): GraphHttpError {
  const err = new Error(`Graph attachment request failed: ${status}`) as GraphHttpError
  err.status = status
  err.headers = Object.fromEntries(headers.entries())
  return err
}

async function graphGetJson<T>(accessToken: string, url: string): Promise<T> {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  })
  if (!res.ok) {
    throw createGraphHttpError(res.status, res.headers)
  }
  return (await res.json()) as T
}

function isCandidateAttachment(att: AttachmentMetadata): boolean {
  const odataType = att['@odata.type']
  if (odataType && odataType !== '#microsoft.graph.fileAttachment') {
    return false
  }
  if (att.isInline) return true
  const isImage =
    typeof att.contentType === 'string' && att.contentType.toLowerCase().startsWith('image/')
  return isImage && (att.size ?? 0) <= MAX_IMAGE_SIZE_BYTES
}

async function fetchAttachmentMetadata(
  accessToken: string,
  messageId: string
): Promise<AttachmentMetadata[]> {
  const encodedMsgId = encodeURIComponent(messageId)
  let nextUrl: string | undefined =
    `${GRAPH_BASE_URL}/me/messages/${encodedMsgId}/attachments?$select=id,name,contentType,isInline,size&$top=100`
  const items: AttachmentMetadata[] = []

  for (let page = 0; page < MAX_METADATA_PAGES && nextUrl; page++) {
    const data: AttachmentListResponse = await graphGetJson<AttachmentListResponse>(
      accessToken,
      nextUrl
    )
    if (data.value) {
      items.push(...data.value)
    }
    nextUrl = data['@odata.nextLink']
  }

  return items.filter(isCandidateAttachment)
}

async function fetchSingleAttachment(
  accessToken: string,
  messageId: string,
  attachmentId: string
): Promise<InlineAttachment | null> {
  const url = `${GRAPH_BASE_URL}/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`
  const item = await graphGetJson<InlineAttachment & { '@odata.type'?: string }>(accessToken, url)
  if (item['@odata.type'] && item['@odata.type'] !== '#microsoft.graph.fileAttachment') {
    return null
  }
  return item
}

function chunkSmallAttachments(items: AttachmentMetadata[]): AttachmentMetadata[][] {
  const chunks: AttachmentMetadata[][] = []
  let current: AttachmentMetadata[] = []
  let currentBytes = 0

  for (const item of items) {
    const itemSize = item.size ?? 0
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_ITEMS || currentBytes + itemSize > MAX_BATCH_PAYLOAD_BYTES)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(item)
    currentBytes += itemSize
  }

  if (current.length > 0) {
    chunks.push(current)
  }

  return chunks
}

async function fetchInlineAttachments(messageId: string): Promise<InlineAttachment[]> {
  return withRetry(async () => {
    const accessToken = await getAccessToken()
    const candidates = await fetchAttachmentMetadata(accessToken, messageId)
    if (candidates.length === 0) return []

    const largeItems = candidates.filter((att) => (att.size ?? 0) > DIRECT_FETCH_THRESHOLD_BYTES)
    const smallItems = candidates.filter((att) => (att.size ?? 0) <= DIRECT_FETCH_THRESHOLD_BYTES)
    const results: InlineAttachment[] = []

    const encodedMsgId = encodeURIComponent(messageId)
    for (const chunk of chunkSmallAttachments(smallItems)) {
      const requests: BatchRequest[] = chunk.map((att, idx) => ({
        id: String(idx),
        method: 'GET',
        url: `/me/messages/${encodedMsgId}/attachments/${encodeURIComponent(att.id)}`
      }))

      const responseMap = await graphBatch(accessToken, requests)
      for (let idx = 0; idx < chunk.length; idx++) {
        const res = responseMap.get(String(idx))
        if (res && res.status === 200 && res.body) {
          const item = res.body as InlineAttachment & { '@odata.type'?: string }
          if (!item['@odata.type'] || item['@odata.type'] === '#microsoft.graph.fileAttachment') {
            results.push(item)
          }
        } else {
          // Fall back to a direct GET if a batch sub-request failed (e.g. response size limit)
          const fallback = await fetchSingleAttachment(accessToken, messageId, chunk[idx].id)
          if (fallback) results.push(fallback)
        }
      }
    }

    for (const att of largeItems) {
      const item = await fetchSingleAttachment(accessToken, messageId, att.id)
      if (item) results.push(item)
    }

    return results
  })
}

export function useResolvedMailHtml(message: MailMessage | null): {
  html: string
  loadingImages: boolean
} {
  const [resolved, setResolved] = useState<{
    messageId: string
    attachments: InlineAttachment[] | null
  } | null>(null)

  const isHtml = message !== null && message.body.contentType.toLowerCase() === 'html'
  const messageId = message?.id ?? null
  const bodyContent = message?.body.content ?? ''
  const needsResolution = isHtml && needsAttachmentResolution(bodyContent)

  const cached = messageId ? attachmentCache.get(messageId) : undefined
  const activeAttachments =
    cached ??
    (resolved && messageId && resolved.messageId === messageId ? resolved.attachments : undefined)
  const shouldFetch = Boolean(messageId && needsResolution && activeAttachments === undefined)

  useEffect(() => {
    if (!shouldFetch || !messageId) return
    let cancelled = false

    fetchInlineAttachments(messageId)
      .then((attachments) => {
        if (cancelled) return
        setCachedAttachments(messageId, attachments)
        setResolved({ messageId, attachments })
      })
      .catch((err) => {
        if (cancelled) return
        console.error('Failed to load inline email attachments:', err)
        setResolved({ messageId, attachments: null })
      })

    return () => {
      cancelled = true
    }
  }, [shouldFetch, messageId])

  const html = useMemo(() => {
    if (!isHtml) return ''
    if (activeAttachments && activeAttachments.length > 0) {
      return normalizeEmailHtml(replaceInlineImages(bodyContent, activeAttachments))
    }
    return normalizeEmailHtml(bodyContent)
  }, [isHtml, bodyContent, activeAttachments])

  return { html, loadingImages: shouldFetch }
}
