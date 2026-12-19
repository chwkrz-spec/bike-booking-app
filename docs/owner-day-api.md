# Kalendarz Planu dnia (Day Plan calendar)

`GET /api/staff/owner-day?shopId=…&date=YYYY-MM-DD` jest dostępne dla
Właściciela wypożyczalni (Partner Owner). Dzień i zakres kalendarza są
wyznaczane w strefie `Europe/Warsaw`.

- `today` to bieżąca data, a `date` to data zwróconych operacji. Po pominięciu
  parametru `date` lub podaniu daty spoza kalendarza odpowiedź dotyczy dziś.
  Nieprawidłowa data kalendarzowa powoduje HTTP 400.
- `calendar.minDate` i `calendar.maxDate` to włącznie najwcześniejszy
  aktualny planowany odbiór (Pickup) i najpóźniejsze aktualne planowane
  przyjęcie (Equipment Return) w wybranym punkcie. Obie granice są `null`,
  jeśli w punkcie nie ma rezerwacji. Dziś można wybrać także poza zakresem.
- `operations[].actualAt` podaje zapisany czas wykonania odbioru lub
  przyjęcia, anulowania albo oznaczenia Nieodebrania sprzętu (No-Show).
  Przy braku zapisanego zdarzenia wartość wynosi `null`. Operacja pozostaje
  przypisana do planowanej daty.
- `operations[].scheduleHistory` podaje kolejne zmiany terminu tej
  operacji. Każda zawiera `previousScheduledAt`, `scheduledAt` i
  `approvedAt` na podstawie zapisanej Zmiany rezerwacji (Booking
  Amendment). Czasy operacji są zwracane w formacie ISO 8601 w UTC.

`counts` uwzględnia otwarte operacje pod ich bieżącym planowanym terminem.

`attention` zawiera bieżące sprawy wymagające uwagi w wybranym punkcie
wypożyczalni (Shop), niezależnie od `date`. Wpis typu `overdue-operation`
ma pola `kind: "overdue-operation"` oraz `operation` w tym samym formacie co
pozycje `operations`. Wpisy tego typu obejmują spóźnione odbiory i przyjęcia
wydanego sprzętu w kolejności planowanego terminu. Liczniki dotyczą
wyłącznie pozycji z `operations`.
