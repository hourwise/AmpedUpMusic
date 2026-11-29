/**
 * Site-wide constants and navigation.
 *
 * Navigation lives here rather than in the header markup so that the footer,
 * mobile menu, sitemap and the route-coverage test all read the same list.
 * A route added to the site without appearing here will fail tests/routes.test.ts.
 */

import type { SocialLinks } from '@/types/domain.ts';

/**
 * The ONE ticket-info address (AMPED-R1). Every public "Ticket questions:"
 * link - gig pages, Contact, the Tickets page, the footer and the ticket
 * confirmation email's reply-to contact - resolves through this constant,
 * so changing where ticket questions go is a one-line edit here. The owner's
 * plan is to point it at a mailbox of their choosing later; nothing else
 * needs to move when that day comes.
 */
export const TICKET_INFO_EMAIL = 'tickets@ampedupmusicpromo.co.uk';

export const SITE = {
  name: 'Amped Up Music Promotions',
  shortName: 'Amped Up',
  url: 'https://ampedupmusicpromo.co.uk',
  tagline: 'Live music, properly promoted.',
  description:
    'Amped Up Music Promotions puts on independent live music across the North West. Gig listings and tickets.',
  email: 'hello@ampedupmusicpromo.co.uk',
  ticketsEmail: TICKET_INFO_EMAIL,
  locale: 'en-GB',
  region: 'North West England',
  /**
   * Amped Up's own accounts. List only accounts the owners have confirmed: the
   * mobile menu and the structured data show exactly what is here, so an
   * unconfirmed guess would send people to the wrong place.
   */
  social: {
    instagram: 'https://instagram.com/ampedupmusicpromotions',
  } as SocialLinks,
  photographyPartner: {
    name: 'AnyaParallax',
    url: 'https://anyaparallax.co.uk',
    blurb: 'See photographs from Amped Up shows.',
  },
} as const;

export interface NavItem {
  label: string;
  href: string;
  /** Shown in the primary header nav. Everything else is footer-only. */
  primary?: boolean;
  description?: string;
}

export const PUBLIC_NAV: readonly NavItem[] = [
  { label: 'Gigs', href: '/gigs', primary: true, description: 'Every upcoming Amped Up night' },
  { label: 'Tickets', href: '/tickets', primary: true, description: 'What is on sale right now' },
  { label: 'Artists', href: '/artists', primary: true, description: 'Bands and acts we have put on' },
  { label: 'Gallery', href: '/gallery', primary: true, description: 'Photographs from the shows' },
  { label: 'Past gigs', href: '/past-gigs', primary: true, description: 'The archive' },
  { label: 'Updates', href: '/news', primary: true, description: 'Blog posts, recaps and social updates' },
  { label: 'About', href: '/about', primary: true, description: 'Who we are' },
  { label: 'Promote with us', href: '/promote-with-us', description: 'Artists and venues' },
  { label: 'Contact', href: '/contact', description: 'Get in touch' },
];

export const FOOTER_LEGAL_NAV: readonly NavItem[] = [
  { label: 'Ticket terms', href: '/ticket-terms' },
  { label: 'Privacy', href: '/privacy' },
  { label: 'Accessibility', href: '/accessibility' },
];

export interface AdminNavItem extends NavItem {
  /** Inline SVG key, see src/components/admin/AdminIcon.astro */
  icon: string;
  /** Door Mode is pulled out of the normal chrome on purpose. */
  standalone?: boolean;
}

export const ADMIN_NAV: readonly AdminNavItem[] = [
  { label: 'Dashboard', href: '/admin', icon: 'dashboard' },
  { label: 'Gigs', href: '/admin/gigs', icon: 'calendar' },
  { label: 'Orders', href: '/admin/orders', icon: 'receipt' },
  // AMPED-07D2-3. Next to Orders because that is where an operator goes
  // when somebody says they have been charged and has no ticket.
  { label: 'Payments', href: '/admin/discrepancies', icon: 'receipt' },
  // AMPED-08C1. Ticket-email delivery visibility; read-only until 08C2.
  { label: 'Emails', href: '/admin/emails', icon: 'mail' },
  { label: 'Artists', href: '/admin/artists', icon: 'artist' },
  { label: 'Venues', href: '/admin/venues', icon: 'venue' },
  { label: 'Photos', href: '/admin/media', icon: 'photo' },
  { label: 'Site updates', href: '/admin/updates', icon: 'photo' },
  { label: 'Socials', href: '/admin/social', icon: 'photo' },
  { label: 'Enquiries', href: '/admin/enquiries', icon: 'inbox' },
  { label: 'Mailing list', href: '/admin/mailing-list', icon: 'mail' },
  { label: 'Door Mode', href: '/admin/door', icon: 'scan', standalone: true },
];
