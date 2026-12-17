# Stripe T3 — zwroty i uzgodnienie lokalne

Dowody dla [#35](https://github.com/chwkrz-spec/bike-booking-app/issues/35) pochodzą z żądań HTTP do lokalnej aplikacji i kontrolowanych odpowiedzi Stripe. Testy odczytują historię zwrotów z panelu obsługi i sumy z panelu właściciela (Owner Dashboard).

| Próba | Wynik lokalny |
| --- | --- |
| Wpłata 100 PLN i anulowanie przez osobę wynajmującą według zapisanej polityki 40% | Prowizja 5 PLN. Zwrot 40 PLN obejmuje 38 PLN po stronie wypożyczalni i lokalnie wyliczoną korektę prowizji 2 PLN. |
| Dwie zmiany rezerwacji (Booking Amendments) przy odbiorze i anulowanie przez wypożyczalnię | Z wpłaty 100,09 PLN zwrócono 0,10 PLN, 0,10 PLN i 99,89 PLN. Korekty prowizji w historii wynoszą 0,00 PLN, 0,01 PLN i 4,99 PLN. Wszystkie zwroty dotyczą pierwotnej płatności. |
| Nieudany pełny zwrot 100 PLN | Historia pokazuje status nieudany. Panel wykazuje 100 PLN wpłaty i 0 PLN zakończonych zwrotów. |
| Utrata odpowiedzi po wysłaniu zwrotu i restart ze zmienionym operatorem | Ponowienie używa tego samego klucza idempotencji (idempotency key) i identyfikatora zwrotu. Historia osiąga stan zakończony. |

Panel sumuje kwotę zwrotu po potwierdzeniu przez operatora. W próbie z wieloma zwrotami suma dochodzi do 100,09 PLN po potwierdzeniu ostatniego zwrotu.

Aplikacja oblicza oczekiwany podział zwrotu na podstawie zapisanej wpłaty i prowizji, którą wysłała przy tworzeniu sesji. Dla Stripe oblicza oczekiwaną łączną korektę jako udział łącznej kwoty zwrotów w pierwotnej płatności pomnożony przez pobraną prowizję. Zaokrągla wynik do grosza i odejmuje wcześniejsze korekty. Całość zwrotów do wartości wpłaty pozwala w ten sposób rozliczyć pełną prowizję bez przekroczenia jej wartości.

Adapter wysyła `refund_application_fee=true`. Stripe opisuje zwrot prowizji jako proporcjonalny przy zwrocie częściowym i pełny przy zwrocie całej wpłaty. Odpowiedź obiektu Refund nie podaje kwoty zwróconej prowizji, a dokumentacja nie określa reguły zaokrąglania kolejnych częściowych zwrotów. Kwoty korekt w lokalnej historii to wyliczenia aplikacji. Rzeczywiste korekty prowizji i opłaty wymagają porównania z panelem Stripe według [instrukcji próby](stripe-connect-sandbox.md). [API zwrotów Stripe](https://docs.stripe.com/api/refunds/create)

`node --test test/stripe.test.js` odtwarza próby z tabeli z kontrolowanymi odpowiedziami Stripe.
