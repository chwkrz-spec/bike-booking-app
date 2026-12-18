# Bike Rental Booking

The platform helps bike rental businesses manage their fleet and take bookings at their rental locations.

## Language

**Rental Business (Partner) (Wypożyczalnia rowerów)**:
A business that uses the platform to rent out bikes and manages one or more Shops under a single account.
_Avoid_: Client

**Location (Shop) (Punkt wypożyczalni)**:
A physical rental site operated by a Partner, with its own inventory, rates, and opening hours.

**Bike Category (Kategoria roweru)**:
A kind of bike offered for rental, such as touring or mountain.

**Accessory (Akcesorium)**:
Equipment offered alongside a bike rental, such as a helmet or lock.

**Equipment Group (Grupa sprzętu)**:
A Partner-defined section in the Booking Widget that organizes Bike Categories or Accessories, such as mountain bikes, e-bikes, children's bikes, or accessories.

**Available Quantity (Dostępna liczba sztuk)**:
The number of bikes in a category, or accessories of a type, that a Shop can still commit for a given rental period.

**Renter (Osoba wynajmująca sprzęt)**:
The person who rents a bike or other equipment from a Partner.
_Avoid_: Client

**Booking (Rezerwacja)**:
A commitment by a Shop to provide specified quantities of rental equipment for one pickup and return period at that Shop. A Booking can include several Bike Categories and Accessories.

**Pickup (Odbiór)**:
The handover of equipment by a **Shop** to the **Renter** for a **Booking**.

**Equipment Return (Przyjęcie)**:
The handover of rented equipment back to the **Shop** by the **Renter**.

**Refund (Zwrot środków)**:
The return of all or part of a payment to the **Renter**.

**Refund Case (Sprawa zwrotu środków)**:
A case in which the **Platform Operator** tracks a problem with a **Refund** through resolution. The case and the financial transaction have independent statuses.

**Staff-Assisted Booking (Rezerwacja przygotowana przez obsługę)**:
A Booking prepared by the owner or assigned staff and confirmed when the Renter pays through a private payment link.

**Booking Amendment (Zmiana rezerwacji)**:
A staff-approved change to an existing Booking. At pickup, a Booking Amendment can remove equipment and refund selected charges for the removed items.

**Checkout Hold (Blokada dostępności na czas rezerwacji)**:
A temporary claim on Shop stock while the Renter completes widget checkout or pays for a Staff-Assisted Booking.

**Checkout Resume Link (Link do dokończenia rezerwacji)**:
A private link requested by the Renter to reopen their saved widget checkout for up to 24 hours. Its validity is independent of the Checkout Hold.

**Cancellation Policy (Polityka anulowania)**:
The Partner's terms for how much of a Booking's prepayment is returned when the entire Booking is cancelled or the Renter fails to pick up the equipment.

**No-Show (Nieodebranie sprzętu)**:
A Booking that staff mark after an uncancelled reservation goes uncollected through the Partner's pickup grace period.

**Day Rate (Stawka dzienna)**:
A price for rental time within the opening hours of a single local calendar date.

**24-Hour Rate (Stawka 24-godzinna)**:
A price for up to 24 elapsed hours of rental time, which can span two local calendar dates.

**Booking Widget (Widżet rezerwacji)**:
The Partner-branded booking form that lets Renters choose a Shop or opens the offer for a specific Shop. It can be embedded on a website or opened through a hosted link.

**Owner Dashboard (Panel właściciela)**:
The Partner Owner's view of results across their business, with a filter for an individual Shop.

**Partner Owner (Właściciel wypożyczalni)**:
A person authorized to manage a Partner's business-wide settings, Shops, Staff Members, and Owner Dashboard.

**Staff Member (Pracownik obsługi)**:
A person given credentials by a Partner Owner to manage bookings and stock at assigned Shops, optionally with permission to approve refunds.

**Platform Operator (Operator platformy)**:
The administrator of the booking platform who onboards Partners and oversees system-wide operations.
