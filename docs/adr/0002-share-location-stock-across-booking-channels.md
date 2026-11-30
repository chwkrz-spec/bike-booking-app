# Share Shop stock across booking channels

The pilot targets three Partners and up to ten Shops in total, with planned growth in Shop count and booking volume. Each Shop tracks online stock quantities by Bike Category and Accessory type so staff can adjust inventory as equipment becomes available or goes out of service and assign physical units at pickup. The Booking Widget and Staff-Assisted Bookings draw from the same online stock for overlapping rental periods, so simultaneous attempts for the last unit cannot both succeed. Shops manage pay-at-pickup and walk-in rentals independently using stock they set aside for offline rentals.

For a Staff-Assisted Booking, sending the payment-link email starts one 15-minute Checkout Hold. Opening the link, reviewing and accepting terms, and going to payment all use the time remaining on that hold. For widget checkout, **Confirm selection** starts a visible 15-minute Checkout Hold. Clicking **Pay** during that window carries the hold forward without a gap into a separate 15-minute Przelewy24 payment window. Refreshes and retries keep the deadline for the active step. A new checkout after expiry requires a fresh availability check.

For a 120 PLN widget selection confirmed at 14:03, the first deadline is 14:18. If the Renter clicks **Pay** at 14:11, the payment window is expected to end around 14:26. A widget checkout can hold stock for nearly 30 minutes. Przelewy24 documents a configurable payment time limit. Verify when the timer starts in the Marketplace sandbox before displaying a synchronized payment deadline. [Przelewy24 REST API](https://developers.przelewy24.pl/)

At widget selection confirmation, pickup must be at least 30 minutes away. At sending a staff payment link, pickup must be at least 15 minutes away. The Shop's configured minimum notice applies when it is longer than the applicable checkout minimum.

A Checkout Resume Link expires 24 hours after sending. The Checkout Hold expires on its own deadline and releases unpaid stock. If the Renter returns during an active hold, preserve its deadline. After expiry, check availability and recalculate the quote at current rates. The Renter must confirm the selection again before starting a new payment window. If the previous payment is still processing, show its status and wait for its outcome before starting another attempt. If it has confirmed the Booking, show the confirmation.

Verified payment confirms the Booking, and an unpaid hold releases stock at expiry. If Przelewy24 verifies payment after expiry, the app attempts once to confirm the original Booking at the price paid, for the same Shop, pickup and return times, Bike Categories, quantities, and Accessories. Confirm only if pickup is still in the future, the full selection is available, and a refund has not started. Otherwise issue a full refund if one has not already started, and tell the Renter the Booking could not be fulfilled.

For a corrected Staff-Assisted Booking, secure the replacement selection and swap the hold and payment link together. If Przelewy24 verifies payment against the replaced link, issue a full refund for that payment. The availability retry applies to links that expired without being replaced.

Check availability and reserve all required stock in one operation. Payment reconciliation can confirm the original Booking at most once. If the Booking cannot be fulfilled, reconciliation can initiate the full refund at most once, including when Przelewy24 repeats a notification or verification is retried.

Staff can reduce stock after a breakdown even if it creates a shortage against existing Bookings. The app flags the affected Bookings and stops selling the category for the affected period. Staff can agree on a substitute with the Renter or cancel and issue the full refund.

By default a Booking can start at the exact time another Booking ends. Each Shop can add a turnaround buffer. Overdue equipment remains unavailable while it is out. Staff can see overdue returns and the next affected Bookings so they can arrange substitutes or contact Renters.
