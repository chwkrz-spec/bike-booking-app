# Preserve the Cancellation Policy agreed at booking

Each Partner can adjust one Cancellation Policy across all its Shops for future Bookings. Before payment, checkout identifies the Partner as the seller and shows the applicable rules, including who handles cancellations. Save the exact terms accepted, the acceptance timestamp, and the free-cancellation cutoff with each Booking so a later policy change cannot alter the Renter's agreed terms.

| Default outcome | Refund of prepaid rental price |
| --- | ---: |
| Renter cancels more than 24 hours before pickup | 100% |
| Renter cancels at or within 24 hours before pickup | 50% |
| No-Show | 0% |
| Partner cancels | 100% monetary refund |

The Cancellation Policy applies to whole-Booking cancellations, including the default 50% refund for a late cancellation. Refunds for items removed at pickup follow the [Booking Amendment decision](0005-amend-prepaid-bookings-at-pickup.md). The Partner sets the pickup grace period. Staff can confirm a No-Show once that period has passed and release the equipment for the remaining time.

Record refunds in an append-only history linked to the original payment and commission. For a 500 PLN refund on a 1,000 PLN booking with a 5% commission, the intended reversal is 475 PLN of Partner proceeds and 25 PLN of platform commission. Przelewy24's Marketplace API takes explicit per-account debit amounts. Its standard PLN refund handling is listed at 0 PLN, and its general terms retain the original processing fee. Confirm Model 2 commission reversal, refund funding after payout, applicable provider fees, and KSeF and DAC7 treatment against the agreement and accounting process. [Przelewy24 Marketplace API](https://developers.przelewy24.pl/marketplace/p24MarketplaceAPIDocumentation_1.0.1_en.yaml) · [Przelewy24 general terms and fee schedule](https://www.przelewy24.pl/storage/app/media/owu/przelewy24/owu-przelewy24-v.2.0.pdf)

The proposed consumer terms describe the charge as a booking prepayment and explain when the Partner may retain part of it as compensation. Refunds specifically for capacity resold after a cancellation remain outside the pilot workflow. Legal review needs to confirm how the terms address released capacity that is sold again and whether the fixed-date leisure exception and retention terms apply. [Consumer Rights Act, Art. 38](https://eli.gov.pl/api/acts/DU/2026/1244/text/U/D20261244Lj.pdf) · [Civil Code, Arts. 385¹–385³](https://eli.gov.pl/api/acts/DU/2023/1610/text.html)
