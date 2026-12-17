# Odbiór lokalny Stripe T2

Zakres [#34](https://github.com/chwkrz-spec/bike-booking-app/issues/34) i [#31](https://github.com/chwkrz-spec/bike-booking-app/issues/31) sprawdzono w działającej aplikacji na lokalnej bazie SQLite. Odpowiedzi Stripe i przejście przeglądarki do sesji płatności (Checkout Session) były symulowane.

| Scenariusz | Wynik |
| --- | --- |
| Widżet rezerwacji (Booking Widget) i rezerwacja przygotowana przez obsługę (Staff-Assisted Booking) | Oba kanały kierują do Stripe Checkout. Ponowienie używa zapisanej sesji i terminu. Opcja BLIK zależy od konfiguracji. |
| Powrót przed podpisanym powiadomieniem (webhook) | Strona pokazuje oczekiwanie. Po przerwaniu płatności przycisk otwiera tę samą sesję bez zmiany terminu. |
| Brak wymaganych ustawień lub klucz trybu rzeczywistego | Uruchomienie z wybranym Stripe kończy się błędem konfiguracji. Próba otwarcia historycznej sesji przy wyłączonej konfiguracji zwraca HTTP 503 i zachowuje jej termin. Po przywróceniu konfiguracji można wznowić sesję. |
| Podpis, konto, waluta, kwota i tryb | Nieprawidłowe dane są odrzucane. Zdarzenie z trybu rzeczywistego i identyfikator sesji trybu rzeczywistego zwracają HTTP 400. |
| Powtórzenie i odwrócona kolejność | Powtórzenie potwierdzenia nie dubluje rezerwacji (Booking). Zdarzenie nieopłacone po potwierdzeniu zachowuje wynik. Próba przypisania tej samej transakcji do drugiej sesji zwraca HTTP 400 i pozostawia drugą sesję do opłacenia. |
| Spóźniona wpłata z zachowaną dostępnością | Podpisane powiadomienie potwierdza rezerwację po upływie terminu. Otwarta strona wyniku sprawdza status automatycznie do pięciu minut po terminie. Późniejsze potwierdzenie będzie widoczne po odświeżeniu. |

`node --test test/stripe.test.js test/stripe.browser.js` zakończyło się wynikiem 10/10. Przed poprawkami test strony wyniku kończył się przekroczeniem limitu oczekiwania, a test powtórnego przypisania transakcji otrzymywał HTTP 500.

Po poprawce Checkout zaliczono [próbę kartową 100/40 PLN w środowisku testowym Stripe (sandbox)](stripe-results.md#wyniki-po-stronie-stripe). BLIK i kwota opłaty Stripe pozostają niepotwierdzone.
