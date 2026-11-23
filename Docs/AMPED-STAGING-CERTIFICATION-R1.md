# Amped Up R1 staging certification

## Candidate identity and gates

Use one full Git SHA, supplied and approved by the owner for the run. A run is certified only when the build, migration ledger, deployed Worker version, test results and evidence all identify that SHA. Open a new record for a different SHA. Keep evidence in the restricted release record and redact customer details, addresses, QR payloads, order capabilities and credentials.

    test -n "$AMPED_CERT_SHA" || exit 1
    test "$(git rev-parse HEAD)" = "$AMPED_CERT_SHA" || exit 1
    test -z "$(git status --porcelain)" || exit 1
    npm ci
    npm run verify
    node tests/payments/sumup-bundle-scan.mjs
    CLOUDFLARE_ENV=staging AMPED_ENV=staging npm run build

Run in a clean, disposable worktree. The test suite uses temporary D1 and injected payment and email transports. For a rendered smoke test, run `npm run db:migrate` and `npm run db:seed` in a fresh worktree after the default build, then `npm run preview -- --local --ip 127.0.0.1`. Leave payment credentials and sending unset. Inspect the generated staging config separately. It must target staging D1, R2, the five-minute cron and exact SumUp callback. Inspect assets and server output for unintended environment or signing material before any authorised deployment.

| Step | Where and required authority | Procedure and evidence |
|---|---|---|
| 1. Environment and fixture | Local checks now. Scoped Cloudflare access for version, routes, ledger, bindings, cron and Access. Separate approval for staging deployment, migration and fixture writes. | Inspect current versions and D1 `schema_migrations`. Rehearse 0016 to 0019 locally. Record the backup/restore point and previous Worker version-to-SHA mapping. Apply forward migrations through the repository staging runner after approval, compare ledger checksums and create one synthetic published event with a known price and two purchasable units. Confirm zero related orders or outbox rows. Check allowed, anonymous and denied routes plus the exact callback. |
| 2. Hosted checkout | Local injected provider tests now. Hosted needs staging Access, SumUp sandbox access and explicit approval for the test transaction. | Open the event in a clean tab and order the agreed quantity. Verify one order reference, one in-window hold and one hosted session. Compare the provider reference and exact pence with D1. Confirm sandbox mode before proceeding with the agreed test-card flow. |
| 3. Payment verification | Local webhook/verifier tests now. Hosted needs SumUp sandbox and read-only staging evidence. | Complete the approved sandbox payment and return in the same tab. Verify the authenticated lookup, merchant/reference/currency/amount match and a single paid audit. Reload the return page. It must never initiate checkout or credit a status supplied in the URL. |
| 4. Reconciliation and fulfilment | Local synthetic tests now. Hosted needs Cloudflare and SumUp evidence and separate approval for callback suppression on an isolated fixture. | Observe a scheduled tick. For missed-webhook recovery, suppress one notification only if isolation can be guaranteed. Verify one paid transition before hold expiry and one ticket per paid unit. If isolated suppression is unavailable, retain the local evidence and leave hosted recovery open. Verify no oversale or duplicate ticket from repeated callback/cron. |
| 5. Transactional email | Local fake transport now. Hosted needs Resend and Cloudflare access and approval for one controlled send. | Inspect eligible queue rows and prior attempts. Configure just the approved test inbox in `EMAIL_ALLOWED_RECIPIENTS` after authorisation. Verify acceptance, one message ID, actual inbox delivery and one scannable attachment per unit. Check event, dates, order ref and provider delivery or bounce status. Disable staging transport after the approved window unless authorised to leave it on. |
| 6. Admission | Local D1 integration tests now. Hosted needs a named Access operator and the intended scanner. | Select the exact event. Use a keyboard-style QR scanner configured to send Enter. Scan one QR from the approved inbox and inspect one admission and audit. Look up the second ticket by order reference, verify no mutation on lookup and rehearse admitting that unit manually after purchaser verification. |
| 7. Duplicate and wrong event | Local now. Repeat on authorised staging against the same fixtures. | Repeat an admitted QR and confirm “Already used” with the original time. Cross-check QR after manual admission and manual after QR. Try a different event and an invalid QR. Counts and audit cardinality must stay unchanged. Pasted decoded text is useful evidence when a device is unavailable. The device rehearsal remains open. |
| 8. Exceptions | Local fake provider and synthetic refunds now. Hosted decline and late cases need approved SumUp sandbox actions. Any hosted refund or send needs separate authorisation. | Record each case below. Use only designated sandbox fixtures with approval. Stop if mode, identity, data or payment state is uncertain. |

## Exceptions

- **Lost response and retry.** Drop only the browser response in an isolated seam or existing injected test. Resubmit the same attempt. Expect one local order, one provider session and at most one hold. Changed basket/details are refused. A timed-out provider create retains a support reference and issues no additional POST on replay. For operator recovery, look up SumUp by the same merchant order reference and compare currency, amount, status and merchant before acting. [SumUp checkout lookup by reference](https://developer.sumup.com/api/checkouts/list/)
- **Pending and decline.** Exercise a sandbox decline and an abandoned checkout. A correlated decline may appear while the order is still unconfirmed. Verify that no new payment instruction, stock claim or ticket appears. Revisit after expiry and check that unresolved status directs the buyer to support. A later verified success within the window can produce confirmation.
- **Capacity and late settlement.** Race two sessions for the last unit. Only the winning hold may expose its hosted redirect. Expiry must have no effect on paid inventory. A verified payment after release must create discrepancy evidence and leave fulfilment for operator review.
- **Email recovery.** Exercise transient retry and an abandoned lease with the same frozen intent and key. Check a retry beyond the safe window is held. Run a rejected-recipient case with a fake provider and verify zero HTTP calls. Investigate ambiguous and legacy attempts in the provider before authorising any replacement message.
- **Refund.** Simulate external evidence locally. Record a partial amount, repeat the evidence ID, attempt an over-credit and record the verified remainder. Expect one audit per evidence ID, conservative review during partial refund and no QR or manual admission after a full refund. Hosted refund exercise requires explicit SumUp sandbox authority or recorded acceptance of local-only evidence.

Stop if resource bindings, SHA, merchant mode, sender or recipient differ from the approved record, if more payments/messages arrive than expected, or if inventory, payment, delivery or admission state diverges. Preserve evidence. Data cleanup and rollback remain controlled changes.

## Manual refunds and missing tickets

1. Verify purchaser identity through the monitored ticket inbox. Match order reference, original merchant checkout and exact amount. Check earlier refunds and admissions. Put disruption instructions in the event notice and communicate using the approved operator channel.
2. The authorised operator verifies the external refund in SumUp under a separate approval. Keep the distinct, durable refund evidence ID and amount in pence. If no distinct ID is available, agree a durable convention before making a local record.
3. Open the matching Admin Orders row. Use **Record a confirmed refund** with the ID and exact pence. Access users in `REFUND_OPERATOR_EMAILS` control this recorder. Confirm the order and audit. Replaying identical evidence is safe. A changed order or amount for the same evidence ID is refused.
4. A full refund blocks admission and marks unused tickets refunded. Checked-in tickets retain their history. A partial refund blocks automatic admission for all tickets on the order. Have the door lead verify the affected units against evidence and follow the owner-approved exception procedure. There is no automatic partial-refund override.
5. For a missing email, check the order and outbox first. An eligible paid ticket can use event-scoped manual lookup by exact order or ticket reference. Verify purchaser identity and admit the intended unused unit. If the record or network is unavailable, escalate to the door lead and document the outcome.

## Certification record

Record date, exact SHA and Worker version, staging D1 and ledger check, approved sandbox merchant, recipient identifier, Access checks, synthetic fixture and anonymised order reference, outcomes, rollback point and owner sign-off. Identify any untested cases. Passing the local test suite leaves hosted certification open.
