/**
 * Provider-independent ticket-confirmation rendering (AMPED-08C1).
 *
 * The payload snapshot is the contract. It is built once, when the delivery
 * intent is created, from the data current at that moment — the event and
 * venue details are frozen AT CONFIRMATION CREATION TIME, not at purchase:
 * the order schema never captured them at purchase, so calling them
 * purchase-time facts would be a lie. Every retry renders the same stored
 * payload, so a later edit to a gig or a venue cannot silently rewrite a
 * queued message.
 *
 * Rendering is a pure function of (payload, signing keys). It performs no I/O,
 * calls no provider, reads no clock and uses no randomness, so re-rendering
 * the same intent produces semantically identical content.
 *
 * The QR PNGs are generated locally (see ./qr-png.ts) from the already-issued
 * 08B credentials. This module signs with the existing ticket token service;
 * it never creates a credential and never touches the signing secret beyond
 * handing it to that service.
 */

import { formatFullDate, formatTime } from '@/lib/dates.ts';
import { AGE_RESTRICTION_LABEL } from '@/lib/text.ts';
import { SITE } from '@/lib/site.ts';
import type { AgeRestriction } from '@/types/domain.ts';
import type { TicketTokenService } from '../tickets/token.ts';
import { bytesToBase64, renderTicketQrPng } from './qr-png.ts';

export const TICKET_CONFIRMATION_MESSAGE_TYPE = 'ticket-confirmation';
export const TICKET_CONFIRMATION_VERSION = 1;
export const TICKET_CONFIRMATION_TEMPLATE = 'ticket-confirmation.v1';

/**
 * The ticket contact address frozen into every payload. Read from the single
 * site constant so the queue can never drift from the published address.
 */
export const TICKET_CONFIRMATION_CONTACT_EMAIL = SITE.ticketsEmail;

/** `ampedup:ticket-confirmation:v1:<order-id>` (AMPED-08C1 requirement 10). */
export function ticketConfirmationIdempotencyKey(orderId: string): string {
  return `ampedup:${TICKET_CONFIRMATION_MESSAGE_TYPE}:v${TICKET_CONFIRMATION_VERSION}:${orderId}`;
}

/** The frozen attachment-time snapshot of one ticket in the message. */
export interface TicketConfirmationTicket {
  ticketId: string;
  reference: string;
  /** The immutable purchased name where available, from the order item. */
  ticketTypeName: string;
  credentialId: string;
}

export interface TicketConfirmationPayload {
  messageType: typeof TICKET_CONFIRMATION_MESSAGE_TYPE;
  version: typeof TICKET_CONFIRMATION_VERSION;
  template: typeof TICKET_CONFIRMATION_TEMPLATE;
  orderReference: string;
  recipient: string;
  event: {
    title: string;
    doorsAt: string;
    startsAt: string;
    ageRestriction: AgeRestriction;
    /** The presentation basis: all times are formatted in this zone. */
    timeZone: 'Europe/London';
  };
  venue: {
    name: string;
    addressLine1: string;
    addressLine2: string | null;
    city: string;
    postcode: string;
  };
  /** Every durable ticket in the order, in stable order. */
  tickets: TicketConfirmationTicket[];
  /** Frozen too: a later site-config change must not alter a queued message. */
  contactEmail: string;
}

/** Canonical JSON for storage and hashing. Key order is construction order. */
export function canonicalPayloadJson(payload: TicketConfirmationPayload): string {
  return JSON.stringify(payload);
}

/** SHA-256 of the exact stored payload text, lowercase hex. */
export async function payloadHash(payloadJson: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payloadJson));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Shape check for a payload read back from the outbox. */
export function isTicketConfirmationPayload(value: unknown): value is TicketConfirmationPayload {
  if (typeof value !== 'object' || value === null) return false;
  const payload = value as Partial<TicketConfirmationPayload>;
  if (
    payload.messageType !== TICKET_CONFIRMATION_MESSAGE_TYPE ||
    payload.version !== TICKET_CONFIRMATION_VERSION ||
    typeof payload.orderReference !== 'string' ||
    typeof payload.recipient !== 'string' ||
    typeof payload.event?.title !== 'string' ||
    typeof payload.event?.startsAt !== 'string' ||
    typeof payload.event?.doorsAt !== 'string' ||
    typeof payload.venue?.name !== 'string' ||
    typeof payload.contactEmail !== 'string' ||
    !Array.isArray(payload.tickets) ||
    payload.tickets.length === 0
  ) {
    return false;
  }
  return payload.tickets.every(
    (ticket) =>
      typeof ticket?.ticketId === 'string' &&
      typeof ticket?.reference === 'string' &&
      typeof ticket?.credentialId === 'string' &&
      typeof ticket?.ticketTypeName === 'string',
  );
}

/** Brand colours, matching the site and `public/favicon.svg`. */
const BRAND = {
  ink: '#08080B',
  volt: '#E8FF3A',
  accent: '#FF3B6B',
  page: '#EDEDF0',
  panel: '#F5F5F7',
  muted: '#55555F',
  headerMuted: '#B4B4BE',
} as const;

/** The favicon's four bars, drawn as table cells (no image to block). */
const LOGO_BARS = [
  { height: 11, colour: BRAND.volt },
  { height: 23, colour: BRAND.volt },
  { height: 17, colour: BRAND.volt },
  { height: 7, colour: BRAND.accent },
] as const;

const FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";
const MONO = "'Courier New', Courier, monospace";

/** Big enough to fill a phone's camera frame on its own. */
const QR_DISPLAY_PX = 260;
/** Space between ticket cards, so one camera frame holds one code. */
const TICKET_GAP_PX = 64;
/** Marks the end of the ticket cards in the HTML (tests use it). */
export const TICKETS_END_MARKER = '<!-- /tickets -->';

export interface RenderedEmailAttachment {
  filename: string;
  /** RFC 2392 content id without angle brackets; HTML uses `cid:<id>`. */
  contentId: string;
  mimeType: 'image/png';
  contentBase64: string;
}

export interface RenderedTicketConfirmation {
  subject: string;
  text: string;
  html: string;
  attachments: RenderedEmailAttachment[];
}

/** Deterministic filename for a ticket's QR attachment. */
export function qrAttachmentFilename(reference: string): string {
  return `qr-${reference.toLowerCase()}.png`;
}

/** Deterministic RFC 2392 content id for a ticket's QR attachment. */
export function qrAttachmentContentId(reference: string): string {
  return `qr-${reference.toLowerCase()}@${SITE.url.replace(/^https?:\/\//, '')}`;
}

export async function renderTicketConfirmation(
  payload: TicketConfirmationPayload,
  tokens: TicketTokenService,
): Promise<RenderedTicketConfirmation> {
  const dateLabel = formatFullDate(payload.event.startsAt);
  const doorsLabel = formatTime(payload.event.doorsAt);
  const startsLabel = formatTime(payload.event.startsAt);
  const venueAddressLines = venueAddress(payload);
  const admission =
    payload.event.ageRestriction === 'all-ages'
      ? null
      : `Admission: ${AGE_RESTRICTION_LABEL[payload.event.ageRestriction]}`;

  const attachments: RenderedEmailAttachment[] = [];
  for (const ticket of payload.tickets) {
    // Reuse the accepted 08B signer. The credential already exists; this
    // step must never create or replace one.
    const token = await tokens.sign(ticket.credentialId);
    const png = await renderTicketQrPng(token);
    attachments.push({
      filename: qrAttachmentFilename(ticket.reference),
      contentId: qrAttachmentContentId(ticket.reference),
      mimeType: 'image/png',
      contentBase64: bytesToBase64(png),
    });
  }

  const subject = `Your tickets for ${payload.event.title} (order ${payload.orderReference})`;

  const ticketLines = payload.tickets.map(
    (ticket, index) =>
      `  ${index + 1}. ${ticket.reference} - ${ticket.ticketTypeName} (attached: ${qrAttachmentFilename(ticket.reference)})`,
  );

  const text = [
    'Amped Up Music Promotions',
    '',
    'Thanks - your tickets are below, and each QR code is attached to this email.',
    '',
    payload.event.title,
    `${dateLabel}, doors ${doorsLabel}, live music from ${startsLabel}.`,
    payload.venue.name,
    ...venueAddressLines,
    ...(admission ? ['', admission] : []),
    '',
    `Order reference: ${payload.orderReference}`,
    '',
    `Your tickets (${payload.tickets.length}):`,
    ...ticketLines,
    '',
    'There is one QR code per person, and each one works once. If your group is arriving separately, forward this email or send each person their own code.',
    '',
    'Show the QR codes on your phone or print them out.',
    'If a QR code will not scan, speak to the door team and have your order reference ready.',
    '',
    `Questions? Contact ${payload.contactEmail}.`,
    '',
  ].join('\n');

  const ticketCount = payload.tickets.length;
  const htmlTicketCards = payload.tickets
    .map((ticket, index) =>
      [
        // A tall spacer between cards keeps two codes out of one camera frame.
        ...(index > 0 ? [`<tr><td height="${TICKET_GAP_PX}" style="height:${TICKET_GAP_PX}px;font-size:0;line-height:0;">&nbsp;</td></tr>`] : []),
        '<tr><td align="center">',
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:2px solid ${BRAND.ink};border-radius:14px;background:#ffffff;">`,
        '<tr><td align="center" style="padding:24px 16px 28px;">',
        `<p style="margin:0 0 4px;font:700 12px/1.4 ${FONT};letter-spacing:2px;text-transform:uppercase;color:${BRAND.muted};">Ticket ${index + 1} of ${ticketCount}</p>`,
        `<p style="margin:0 0 4px;font:700 20px/1.3 ${MONO};color:${BRAND.ink};">${escapeHtml(ticket.reference)}</p>`,
        `<p style="margin:0 0 20px;font:400 15px/1.4 ${FONT};color:${BRAND.ink};">${escapeHtml(ticket.ticketTypeName)}</p>`,
        `<img src="cid:${escapeHtml(qrAttachmentContentId(ticket.reference))}" alt="QR code for ticket ${escapeHtml(ticket.reference)}" width="${QR_DISPLAY_PX}" height="${QR_DISPLAY_PX}" style="display:block;width:${QR_DISPLAY_PX}px;max-width:100%;height:auto;border:0;background:#ffffff;" />`,
        `<p style="margin:16px 0 0;font:400 13px/1.4 ${FONT};color:${BRAND.muted};">One person, one scan</p>`,
        '</td></tr></table>',
        '</td></tr>',
      ].join('\n'),
    )
    .join('\n');

  const paragraph = (inner: string, extra = ''): string =>
    `<p style="margin:0 0 16px;font:400 16px/1.5 ${FONT};color:${BRAND.ink};${extra}">${inner}</p>`;

  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<meta name="color-scheme" content="light" />',
    `<title>${escapeHtml(subject)}</title>`,
    '</head>',
    `<body style="margin:0;padding:0;background:${BRAND.page};">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BRAND.page};">`,
    '<tr><td align="center" style="padding:24px 12px;">',
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;">`,
    // Header: the logo is drawn with table cells, so it shows even when the
    // mail client blocks images.
    `<tr><td style="background:${BRAND.ink};padding:22px 24px;border-bottom:4px solid ${BRAND.volt};">`,
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>',
    LOGO_BARS.map(
      (bar) =>
        `<td valign="bottom" style="padding-right:3px;"><div style="width:6px;height:${bar.height}px;background:${bar.colour};border-radius:2px;font-size:0;line-height:0;">&nbsp;</div></td>`,
    ).join(''),
    `<td valign="middle" style="padding-left:10px;"><p style="margin:0;font:900 24px/1 ${FONT};letter-spacing:-0.5px;color:#ffffff;">AMPED UP</p>`,
    `<p style="margin:4px 0 0;font:700 10px/1 ${FONT};letter-spacing:3px;color:${BRAND.headerMuted};">MUSIC PROMOTIONS</p></td>`,
    '</tr></table>',
    '</td></tr>',
    '<tr><td style="padding:28px 24px 8px;">',
    `<p style="margin:0 0 8px;font:700 12px/1.4 ${FONT};letter-spacing:2px;text-transform:uppercase;color:${BRAND.accent};">Your tickets</p>`,
    `<h1 style="margin:0 0 16px;font:900 28px/1.15 ${FONT};color:${BRAND.ink};">${escapeHtml(payload.event.title)}</h1>`,
    paragraph('Thanks - your tickets are below, and each QR code is attached to this email.'),
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BRAND.panel};border-left:4px solid ${BRAND.accent};border-radius:8px;margin:0 0 16px;">`,
    '<tr><td style="padding:16px 18px;">',
    `<p style="margin:0 0 12px;font:400 16px/1.5 ${FONT};color:${BRAND.ink};"><strong>${escapeHtml(dateLabel)}</strong><br />Doors ${escapeHtml(doorsLabel)}, live music from ${escapeHtml(startsLabel)}.</p>`,
    `<p style="margin:0;font:400 16px/1.5 ${FONT};color:${BRAND.ink};"><strong>${escapeHtml(payload.venue.name)}</strong><br />${venueAddressLines.map(escapeHtml).join('<br />')}</p>`,
    ...(admission ? [`<p style="margin:12px 0 0;font:400 16px/1.5 ${FONT};color:${BRAND.ink};">${escapeHtml(admission)}</p>`] : []),
    '</td></tr></table>',
    paragraph(`Order reference: <strong style="font-family:${MONO};">${escapeHtml(payload.orderReference)}</strong>`),
    '</td></tr>',
    '<tr><td style="padding:8px 24px 0;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">',
    htmlTicketCards,
    '</table>',
    `${TICKETS_END_MARKER}`,
    '</td></tr>',
    '<tr><td style="padding:28px 24px 8px;">',
    paragraph('There is one QR code per person, and each one works once. If your group is arriving separately, forward this email or send each person their own code.'),
    paragraph('Show the QR codes on your phone or print them out. If a QR code will not scan, speak to the door team and have your order reference ready.'),
    paragraph(`Questions? Contact <a href="mailto:${escapeHtml(payload.contactEmail)}" style="color:${BRAND.ink};font-weight:700;">${escapeHtml(payload.contactEmail)}</a>.`),
    '</td></tr>',
    `<tr><td style="background:${BRAND.ink};padding:16px 24px;">`,
    `<p style="margin:0;font:400 12px/1.5 ${FONT};color:${BRAND.headerMuted};">Amped Up Music Promotions · <a href="${escapeHtml(SITE.url)}" style="color:${BRAND.volt};text-decoration:none;">${escapeHtml(SITE.url.replace(/^https?:\/\//, ''))}</a></p>`,
    '</td></tr>',
    '</table>',
    '</td></tr>',
    '</table>',
    '</body>',
    '</html>',
  ].join('\n');

  return { subject, text, html, attachments };
}

function venueAddress(payload: TicketConfirmationPayload): string[] {
  const { addressLine1, addressLine2, city, postcode } = payload.venue;
  return [addressLine1, addressLine2, `${city} ${postcode}`.trim()].filter(
    (line): line is string => typeof line === 'string' && line.length > 0,
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
