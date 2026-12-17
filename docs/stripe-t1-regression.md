# Odbiór Stripe T1

Na gałęzi bazowej `1a2adb0` oba kanały używają ustawienia operatora płatności (payment provider) platformy przy tworzeniu próby. Kolejne operacje korzystają z operatora i konta zapisanego przy płatności. Przejrzano tworzenie prób, bramki symulatora, migrację schematu oraz wybór operatora zwrotu.

- Baza SQLite utworzona przez wersję sprzed integracji Stripe (`d62246f`) zawierała opłaconą próbę symulatora. Po uruchomieniu aktualnej aplikacji z aktywnym Stripe dotychczasowy adres płatności działał. Powiadomienie symulatora potwierdziło rezerwację (Booking), a anulowanie prywatnym linkiem zakończyło zwrot. Liczba wywołań Stripe wyniosła zero. Automatyczny test regresji (regression test) odtwarza stan tabeli płatności w starszym schemacie.
- Publiczne żądania HTTP symulatora odrzuciły płatność Stripe przy odczycie, wpłacie, zakończeniu, zwrocie i powiadomieniu. Próba wymuszenia zwrotu po potwierdzeniu płatności Stripe również zwróciła 404. Poprawne podpisane powiadomienie Stripe potwierdziło rezerwację, a zwrot rozpoczęty przez anulowanie przeszedł przez adapter Stripe.
- Istniejący test ponawia zwrot Stripe po zmianie aktywnego operatora na symulator. Zachowuje konto połączone (connected account) i klucz idempotencji (idempotency key) po utracie odpowiedzi.

Lokalne wyniki z Node.js 24 i symulowanym transportem Stripe. `npm test`: 85 zaliczonych. `npm run test:browser`: 19 zaliczonych.
