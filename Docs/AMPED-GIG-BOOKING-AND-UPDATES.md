# Gig booking and site updates

## Set up the two gigs

Open **Admin → Gigs → New promotion**, or edit an existing gig. Add the title, description, venue, times, age limit and line-up. Under **Artwork**, choose a flyer from your device and describe it for people using screen readers. **Save draft** or **Publish** uploads the selected flyer. Then use **Tickets → How to book** for the booking settings.

| Gig | Setting | What buyers see |
|---|---|---|
| First gig | **Ticketing provider (external booking link)** | Paste the provider’s exact HTTPS booking link. The gig appears in Gigs and Tickets. Its booking buttons open that provider’s site, where the customer completes the purchase. **Amped Up is still the seller and the organiser**: ticket questions come to the ticket-info address, not to the provider. |
| Second gig | **Amped Up checkout (SumUp)** | Set each ticket type, price and capacity. The gig page opens its own Amped Up ticket form. SumUp and Amped Up fulfilment follow the certified house workflow. |
| An announcement without a buying link | **Promotion only (hide ticket buying)** | The gig page and public diary entry stay visible. The booking controls and the gig’s entry on the Tickets page are hidden. |

Save changes or publish each gig. Open both public gig pages and the Tickets index before sharing links. A copied promotion starts without the source event’s external booking link. Switching away from Amped Up checkout keeps existing ticket types, orders and active reservations. Check existing orders before changing a live gig’s booking method. A previously opened SumUp session may still complete, and a booking link already shared still points at the provider’s page, so check it before you publish.

## Publish news and recaps

Open **Admin → Site updates**. Choose **Blog**, **Gig recap**, or **Social post**. Add a title, text, an optional related gig and an optional cover image with a description. Choose the cover file from your device. **Upload and preview** shows it before publishing, or **Save draft** and **Publish** can upload it for you. Social posts need a link to the original post and can leave the text blank. Save a draft or publish to **Updates**. Posts linked to a gig also appear on the related gig or archive page. Edit a published post to retain its public link, or unpublish it to remove it from public view.

## Staging acceptance

Apply forward migrations 0020 and 0021 through the existing release procedure before running this build against staging. Keep the staged release record tied to this branch’s exact commit. Verify all three modes in one public listing and switch a published synthetic gig from internal to external to promotion only. Verify no new Amped Up checkout for either non-internal mode, and preserve an older local order. Exercise a draft, a published recap linked to a gig, a social link and unpublish. Create a gig with a flyer, replace the flyer on an existing gig and publish a recap with a cover uploaded from its editor. Verify that the site serves each image and the draft stays private until published. Use the owner’s actual ticketing provider booking link only after confirming that it belongs to the intended event, and check that the gig page names the right platform.
