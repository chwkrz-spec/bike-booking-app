# Pilot operations

The project owner approved this pilot scope as the basis for implementation on 20 November 2026, including the minimum pickup notice rules below. The pilot targets three Partners and up to ten Shops in total.

Related decisions cover [settlement](adr/0001-rental-business-as-seller.md), [stock and checkout](adr/0002-share-location-stock-across-booking-channels.md), [pricing](adr/0003-quote-the-lowest-applicable-rates.md), [cancellation](adr/0004-preserve-booked-cancellation-policy.md), and [pickup amendments](adr/0005-amend-prepaid-bookings-at-pickup.md).

## Booking Widget

A Partner sets one logo and color scheme and can create multiple widgets. Each widget either lets the Renter choose a Shop or opens the offer for one fixed Shop. The picker is skipped automatically when the Partner has a single Shop. A Partner can use both widget configurations on the same website.

Each widget has one delivery option selected by the Partner. The Owner Dashboard supplies copyable embed code for an inline form or a button that opens a popup, or a copyable URL for a hosted booking page. Changes to a Shop's Bike Categories, Accessories, prices, or availability appear automatically in every widget showing the Shop.

After the Renter selects the Shop and the pickup and return dates and times in Step 1 (**Sprawdź dostępność**) and chooses quantities from the Shop's Equipment Groups in Step 2 (**Kontynuuj**), the widget checks availability and starts a visible 15-minute Checkout Hold in Step 3. During that time the Renter provides an email address, a phone number (country calling code from a list plus subscriber digits without a leading zero), and rider-height fields. Step 3 shows an expandable **Skrócone warunki najmu i dane sprzedawcy** summary and a mandatory acceptance checkbox with a hyperlink opening the full rental terms and seller details in a modal dialog. **Przejdź do płatności** opens the separate 15-minute Przelewy24 payment window in Step 4 while stock remains held. [Checkout Hold rules](adr/0002-share-location-stock-across-booking-channels.md)

An optional checkbox in Step 3 lets the Renter request a Checkout Resume Link in case payment is not completed. If checked and the 15-minute payment window after **Przejdź do płatności** expires without verified payment, the app sends one email with a private link to the saved selection and form details. The link is valid for 24 hours from sending and does not extend the Checkout Hold. If payment succeeds within the 15-minute window, no resume link is sent. Resuming after expiry requires confirming availability and the current price before a new payment session. When a late payment is processing or has already confirmed the Booking, the link shows that status.

## Renter booking and changes

Renters book as guests. Each Booking covers one Shop and one time window for pickup and return, with multiple Bike Categories and Accessories available in the same Booking. The confirmation email contains a private link to view or cancel the entire Booking. For changes such as a different pickup time or fewer bikes, staff check stock and agree on any price change with the Renter before updating the Booking. At pickup, staff can [amend a prepaid Booking and refund selected charges](adr/0005-amend-prepaid-bookings-at-pickup.md).

Checkout always collects one rider height for each bike in the Booking after selection. Two touring bikes and two children's bikes require four heights. Heights belong to the Booking so staff can prepare suitable equipment before pickup. Inventory continues to be pooled by Bike Category and physical units are assigned at pickup.

Damage deposits are handled independently by Shops and are outside the scope of the pilot app.

Each Shop can set the minimum notice before pickup, how far ahead Renters can book, and the maximum rental duration. Assigned staff can edit the Shop's minimum notice, which can require more time than the channel minimum of 30 minutes for widget selection or 15 minutes for staff payment links. An owner can copy booking limits, hours, turnaround buffers, Bike Categories, Accessories, and rates from another Shop under the same Partner. The destination Shop has its own stock quantities and can edit the copied settings independently.

The pilot uses Polish throughout the dashboard and Renter experience, with prices in PLN and pickup and return times in Polish local time. The app provides English versions of its Renter interface and messages. Partners supply English versions of custom descriptions and rental terms. English checkout becomes available for a Shop once its English rental terms are provided. A Booking made in English receives its emails and other Renter-facing communications in English.

## Staff-Assisted Bookings

For a call or email enquiry, the owner or assigned staff select the Shop, pickup and return times, Bike Categories, quantities, Accessories, and checkout language. Staff choose Polish or, once the Shop has supplied English terms, English. The app emails the reservation details, total price, 15-minute payment deadline, and private **Pay to confirm** link in that language. The link opens checkout in the same language for the Renter to review and accept the terms before paying. Sending the email starts the single Checkout Hold. Przelewy24 verifies payment and the app confirms the Booking automatically. The Shop handles pay-at-pickup and other offline reservations independently with stock set aside for that purpose.

## Owner Dashboard and staff access

The Owner Dashboard shows booking counts by status, upcoming pickups and returns, online payments collected, and refunds. Booking counts include widget and Staff-Assisted Bookings. Owners can view the whole business and filter by date and Shop.

The owner has access to every Shop and controls business-wide settings and payment setup. Staff can manage bookings and stock at the Shops they are assigned to. The owner can grant selected staff permission to approve refunds at their assigned Shops.

### Przegląd nieznanych wyników wysyłki

Dostęp do ogólnosystemowego API operatora jest domyślnie wyłączony. Aby go włączyć, ustaw niezależny, silny sekret `EMAIL_OPERATOR_TOKEN` na serwerze i przekazuj go w nagłówku `Authorization: Bearer <sekret>` przez zaufane połączenie. Nie udostępniaj go partnerom ani osobom wynajmującym.

`GET /api/operator/email-attempts` zwraca identyfikator wiadomości, dostawcę i czas pierwszej próby dla nieznanych wyników. Po sprawdzeniu dowodu przyjęcia w panelu właściwego dostawcy wywołaj `POST /api/operator/email-attempts/<identyfikator zakodowany jako część URL>/accept` z JSON-em `{"evidence":"identyfikator dowodu"}`. Bez dowodu pozostaw wynik bez zmian. Zapisany dowód jest przechowywany jako referencja przyjęcia. Przy zmianie dostawcy lub konta już rozpoczęte wiadomości pozostają przypisane do pierwotnej konfiguracji.

### Rejestr spraw zwrotów środków

Operator otwiera `/operator/refund-cases` i podaje `EMAIL_OPERATOR_TOKEN`. Rejestr przechowuje token w pamięci otwartej strony. Przed włączeniem ręcznej obsługi ustaw `EMAIL_OPERATOR_ACTOR` na stały identyfikator osoby, której wydano ten token. Przy przekazaniu obsługi innej osobie zmień razem token i identyfikator. Dotychczasowy dostęp do odczytu pozostaje dostępny z samym tokenem.

Ręczne zamknięcie wymaga potwierdzenia pełnej wypłaty albo udokumentowania braku dalszej należności. Podaj podstawę weryfikacji, np. numer potwierdzenia przelewu, oraz uzasadnienie. Rejestr zapisuje te dane z identyfikatorem operatora i czasem. Kwota bez potwierdzenia w płatnościach oraz status finansowy nadal wynikają z historii płatności. Ewentualna kolejna wypłata korzysta z istniejącej ścieżki płatniczej.
