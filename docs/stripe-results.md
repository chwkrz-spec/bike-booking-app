# Odbiór Stripe Connect

Zakres próby określają [#31](https://github.com/chwkrz-spec/bike-booking-app/issues/31) i [#42](https://github.com/chwkrz-spec/bike-booking-app/issues/42). Odbiór lokalny obejmuje działającą aplikację, jej interfejs użytkownika (user interface) i publiczne żądania HTTP. W środowisku testowym Stripe zaliczono trzy scenariusze kartowego odbioru finansowego #40.

## Wyniki lokalne

Pełne zestawy uruchomiono po poprawce Checkout (`2f43083`), w Node.js 24.14.1. Testy korzystały z symulatora i kontrolowanych odpowiedzi Stripe.

| Polecenie | Wynik |
| --- | --- |
| `npm test` | 105/105 zaliczonych, 0 pominiętych |
| `npm run test:browser` | 23/23 zaliczone, 0 pominiętych |

| Obszar | Co wykazano lokalnie |
| --- | --- |
| Widżet rezerwacji (Booking Widget) i rezerwacja przygotowana przez obsługę (Staff-Assisted Booking) | Oba kanały kierują do sesji Stripe Checkout. Wznowienie zachowuje sesję i termin, a sam powrót przeglądarki pokazuje oczekiwanie na weryfikację. Test lokalny sprawdza konfigurację opcji BLIK. [T2](stripe-t2-regression.md) |
| Podpisane powiadomienia (webhooks) i dostępność | Sprawdzono odrzucanie niepoprawnego podpisu, konta, waluty, kwoty i trybu. Po terminie dostępny wybór można potwierdzić bez powrotu przeglądarki. Konflikt o ostatnią sztukę, nadejście terminu odbioru i zastąpienie linku skutkują pełnym zwrotem (refund). Powtórzone lub starsze zdarzenia zachowują pojedynczy wynik. [T2](stripe-t2-regression.md) · [T9](stripe-t9-regression.md) |
| Zwroty i prowizja platformy (application fee) | Przy 100 PLN aplikacja zleca prowizję 5 PLN. Dla zwrotu 40 PLN historia pokazuje oczekiwane 38 PLN po stronie wypożyczalni i 2 PLN korekty prowizji. Sprawdzono też pełne anulowanie, zmianę rezerwacji (Booking Amendment) przy odbiorze, stan oczekujący, zakończony i nieudany oraz sumy w panelu właściciela (Owner Dashboard). [T3](stripe-t3-regression.md) · [T8](stripe-t8-regression.md) |
| Zmiana operatora płatności (payment provider) i restart | Historyczne płatności symulatora pozostają obsługiwane. Zwrot Stripe zachowuje pierwotnego operatora i klucz idempotencji (idempotency key) po utracie odpowiedzi i restarcie. Operacje symulatora odrzucają płatności Stripe. [T1](stripe-t1-regression.md) · [T3](stripe-t3-regression.md) |

Testy regresji po przeglądzie (review) potwierdziły także:

- Link do dokończenia rezerwacji (Checkout Resume Link) czeka na rozstrzygnięcie Stripe nawet przy dostępnych rowerach i awarii odczytu. Po ostatecznej odmowie można dokonać nowego wyboru. Późna wpłata za poprzedni wybór wraca do osoby wynajmującej sprzęt. [Testy niezawodności](../test/stripe-reliability.test.js)
- Odrzucony zwrot po spóźnionej wpłacie jest widoczny dla obsługi i osoby wynajmującej sprzęt. Przy innej kolejności rozliczenia zwrotów wcześniejsza zmiana rezerwacji nie ukrywa oczekującego ani nieudanego zwrotu za anulowanie. [Testy niezawodności](../test/stripe-reliability.test.js) · [Testy rozliczeń](../test/stripe-settlement.test.js)
- Sesja Stripe Checkout otrzymuje zapisany język rezerwacji i nazwę usługi. [Testy Stripe](../test/stripe.test.js)

## Wyniki po stronie Stripe

**Karta 100/40 PLN — scenariusz zaliczony w środowisku testowym Stripe (sandbox).** Po poprawce Checkout standardowo uruchomiona aplikacja przyjęła 100 PLN kartą. Po anulowaniu przez prywatny link nastąpił dokładnie jeden zwrot (refund) 40 PLN. Stripe potwierdził zmniejszenie prowizji platformy (application fee) z 5 do 3 PLN.

| Etap | Wypożyczalnia | Platforma |
| --- | ---: | ---: |
| Wpłata 100 PLN | 95 PLN | 5 PLN |
| Zwrot 40 PLN | −38 PLN | −2 PLN |
| Pozostaje przed opłatami Stripe | 57 PLN | 3 PLN |

Na koncie testowym `controller.fees.payer = application` wskazuje platformę jako płatnika opłaty Stripe. Na saldzie wypożyczalni jedynym potrąceniem była prowizja platformy. Wynik jest zgodny z założeniem ADR-0001 dotyczącym płatnika w tej próbie. **Kwota opłaty Stripe pozostaje niepotwierdzona**, ponieważ raport szczegółowy wymaga danych produkcyjnych. Nie można zatem ustalić kwoty netto platformy.

Checkout przekazuje listę dozwolonych metod przez `allowed_payment_method_types` i wyłącza automatyczne przeliczanie waluty (`adaptive_pricing[enabled]=false`). Płatność pozostała w PLN.

17 grudnia 2026 r. właściciel potwierdził, że na dwóch osobnych rezerwacjach w Stripe zaliczył pełny zwrot z inicjatywy wypożyczalni oraz zwrot za sprzęt usunięty przy odbiorze. Szczegóły zakresu potwierdzenia i dostępności danych o saldzie są w [raporcie #40](stripe-t8-regression.md). Kanały sprzedaży, BLIK, odmowa i ponowienie, dostarczenie wiadomości, wygaszenie sesji i odtworzenie po restarcie podlegają osobnemu odbiorowi #42. W [pierwotnej kontroli](stripe-connect-sandbox.md#wynik-sprawdzenia-środowiska-testowego-16-grudnia-2026) uprawnienie `blik_payments` pozostawało nieaktywne lub nieprzyznane.

## Jak powtórzyć próbę

1. W testowym panelu Stripe wybierz skonfigurowane konto fikcyjnej wypożyczalni rowerów (Rental Business) z krajem `PL`. Sprawdź `card_payments` i `charges_enabled`. Uruchom kontrolę uprawnień, nasłuch Stripe CLI i aplikację z osobną bazą SQLite według [instrukcji konfiguracji](stripe-connect-sandbox.md#uruchomienie-lokalne). Przy nieaktywnym BLIKU ustaw `STRIPE_BLIK=0`.
2. Otwórz [widżet](http://127.0.0.1:3036/) i [panel obsługi](http://127.0.0.1:3036/staff). Ustaw 40% zwrotu za późne anulowanie. Weź godzinę wynajmu za 100 PLN z odbiorem za mniej niż 24 godziny. Sprawdź sprzedawcę, kwotę i warunki przed opłaceniem testową kartą. Zweryfikuj podpisane zdarzenie i pojedyncze potwierdzenie rezerwacji (Booking). Anuluj przez prywatny link. Powtórz ze świeżą rezerwacją przygotowaną przez obsługę. Gdy `blik_payments` będzie aktywne po obu stronach, włącz `STRIPE_BLIK=1` i powtórz próbę 100/40 PLN BLIKIEM.
3. Dla obu kont porównaj płatność bezpośrednią (direct charge), zwrot i ruchy salda. Przed opłatami oczekujemy podziału 95 PLN dla wypożyczalni i 5 PLN dla platformy. Zwrot 40 PLN powinien obciążyć obie strony odpowiednio o 38 PLN i 2 PLN, pozostawiając 57 PLN i 3 PLN. Sprawdź pełny zwrot i zmianę przy odbiorze osobno. [Scenariusze rozliczeń i porównanie opłat](stripe-t8-regression.md#instrukcja-powtórzenia-prób)
4. Sprawdź w obu kanałach przerwanie i wznowienie bez przesunięcia terminu, powrót przed i po powiadomieniu, zamknięcie przeglądarki bez powrotu, odmowę, wygaśnięcie, późną wpłatę, konflikt o ostatnią sztukę, zastąpienie linku oraz ponowienie zdarzenia po restarcie. Porównaj stan aplikacji, wiadomości i liczbę operacji w Stripe. [Scenariusze niezawodności](stripe-t9-regression.md#do-sprawdzenia-na-koncie-testowym-po-36)
5. Zapisz wyniki osobno dla każdej metody i kanału w [#42](https://github.com/chwkrz-spec/bike-booking-app/issues/42), z odsyłaczem z [#31](https://github.com/chwkrz-spec/bike-booking-app/issues/31). Wystarczą kwoty, stany, liczba operacji i opis rozbieżności. Pomiń sekrety, dane osób wynajmujących sprzęt i prywatne linki.

Przed sprzedażą trzeba potwierdzić płatnika i wysokość opłat dla konfiguracji produkcyjnej. Odbiór dotyczy środowiska testowego. Uruchomienie sprzedaży, wybór operatora produkcyjnego oraz [#17](https://github.com/chwkrz-spec/bike-booking-app/issues/17) i [#18](https://github.com/chwkrz-spec/bike-booking-app/issues/18) pozostają poza tym odbiorem. [ADR-0001](adr/0001-rental-business-as-seller.md)
