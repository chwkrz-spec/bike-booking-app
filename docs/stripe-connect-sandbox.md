# Stripe Connect w środowisku testowym (sandbox)

## Przygotowanie

Właściciel platformy sam założy konto Stripe i wklei tajny klucz testowy (test secret API key) zaczynający się od `sk_test_` do lokalnego pliku `.env` jako `STRIPE_SECRET_KEY`. Klucza nie umieszczamy w rozmowie, zgłoszeniach ani logach. Do weryfikacji podpisanych powiadomień (webhooks) potrzebny będzie osobny sekret podpisu (signing secret).

Pierwszą próbę przeprowadzimy lokalnie na Macu, z osobną bazą SQLite i jedną fikcyjną polską wypożyczalnią (Rental Business). Jej konto połączone (connected account) przygotujemy ręcznie. Wybór operatora produkcyjnego pozostaje otwarty.

## Zakres próby

- Dla nowych płatności całej platformy wybieramy jednego operatora (payment provider), aby skupić wolumen transakcji i ułatwić negocjowanie stawek. Wymienne adaptery (adapters) pozwolą zmienić operatora. Istniejące płatności i zwroty obsługuje pierwotny operator, także w przypadku wcześniejszych płatności symulatora.
- Widżet rezerwacji (Booking Widget) i rezerwacja przygotowana przez obsługę (Staff-Assisted Booking) prowadzą do Stripe Checkout. Tam osoba wynajmująca sprzęt (Renter) wybiera kartę lub BLIK. Jeśli BLIK będzie niedostępny, odnotujemy ograniczenie i przeprowadzimy próbę kartą.
- Zachowujemy [reguły dostępności](adr/0002-share-location-stock-across-booking-channels.md). Widżet daje osobne 15 minut na płatność, a link od obsługi wykorzystuje czas pozostały z pierwotnych 15 minut. Po upływie terminu aplikacja zleca zamknięcie otwartej sesji Stripe. Rezerwację potwierdzamy po weryfikacji płatności.
- Zgodnie z [ADR-0001](adr/0001-rental-business-as-seller.md) sprzedawcą jest wypożyczalnia. Sprawdzimy płatność bezpośrednią (direct charge) z prowizją platformy (application fee) 5%. Zweryfikujemy, czy platforma może pokrywać opłaty Stripe ze swojej prowizji. Rozbieżność wymaga decyzji biznesowej przed uruchomieniem sprzedaży.

## Próba odbiorcza

Przed rezerwacją ustawiamy w testowej polityce anulowania (Cancellation Policy) zwrot 40% za późne anulowanie. Po wpłacie 100 PLN osoba wynajmująca anuluje rezerwację w tym okresie przez prywatny link. Sprawdzamy w aplikacji i Stripe zwrot 40 PLN oraz zmniejszenie prowizji z 5 do 3 PLN przed opłatami operatora. Powtarzamy próbę dla każdej dostępnej metody.

Przez istniejące funkcje aplikacji sprawdzimy też pełny zwrot i zmianę rezerwacji (Booking Amendment). Testy obejmą spóźnioną płatność i ponowione powiadomienia, które nie mogą powodować podwójnego potwierdzenia ani zwrotu. Zachowujemy testy automatyczne z symulatorem.

## Uruchomienie lokalne

1. W tym samym środowisku testowym Stripe Connect sprawdź, czy fikcyjna wypożyczalnia ma kraj `PL`, aktywne uprawnienie `card_payments` i włączone obciążenia (`charges_enabled`). Sprawdź `blik_payments` platformy i konta połączonego. Jeśli któreś z uprawnień BLIKA nie jest aktywne, ustaw `STRIPE_BLIK=0` i przejdź próbę kartą. [Uprawnienia kont Stripe Connect](https://docs.stripe.com/connect/account-capabilities)
2. W osobnym terminalu zaloguj [Stripe CLI](https://docs.stripe.com/stripe-cli) do tego samego środowiska poleceniem `stripe login`. Uruchom polecenie poniżej i pozostaw proces uruchomiony. Sekret podpisu z tego nasłuchu wprowadź lokalnie jako `STRIPE_WEBHOOK_SECRET`.

   ```sh
   stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired,refund.created,refund.updated \
     --forward-connect-to http://127.0.0.1:3036/api/stripe/webhook
   ```

   Zestawienie płatności używa daty potwierdzenia podanej w zdarzeniu Stripe. Jeżeli starsze dane lub odczyt stanu nie zawierają tej daty, zestawienie używa czasu odczytu do chwili otrzymania właściwego zdarzenia.

3. W lokalnym pliku `.env` przeznaczonym dla tej próby ustaw poniższe zmienne.

| Zmienna | Wartość |
| --- | --- |
| `PAYMENT_PROVIDER` | `stripe` |
| `STRIPE_SECRET_KEY` | Testowy klucz platformy |
| `STRIPE_CONNECTED_ACCOUNT` | Identyfikator fikcyjnej wypożyczalni zaczynający się od `acct_` |
| `STRIPE_WEBHOOK_SECRET` | Sekret z nasłuchu Stripe CLI zaczynający się od `whsec_` |
| `STRIPE_BLIK` | `1` po aktywacji BLIKA, w pozostałych przypadkach `0` |

   Sprawdź dostęp i uprawnienia poleceniem `node --env-file=.env tools/stripe-sandbox-preflight.js`. Wykonuje żądania odczytu do Stripe i wypisuje stany bez identyfikatorów kont ani sekretów.

4. W katalogu roboczym gałęzi `codex/stripe-connect` uruchom aplikację w Node.js 24. Polecenia tworzą bazę w katalogu przeznaczonym dla tej próby. Do zachowania danych między uruchomieniami użyj ponownie tej samej ścieżki.

   ```sh
   sandbox_dir="$(mktemp -d "${TMPDIR:-/tmp}/bike-stripe-sandbox.XXXXXX")"
   PORT=3036 BOOKING_DATABASE="$sandbox_dir/stripe-sandbox.sqlite" node --env-file=.env src/server.js
   ```

   Zaloguj się do [panelu obsługi](http://127.0.0.1:3036/staff) jako `obsluga` z hasłem z terminala. Ustaw stawkę godzinową roweru na 100 zł bez tańszych stawek alternatywnych i ustaw 40% zwrotu przy późnym anulowaniu z granicą 24 godzin.

5. Otwórz [widżet](http://127.0.0.1:3036/). Wybierz godzinę wynajmu z odbiorem za mniej niż dobę i sprawdź kwotę przed zapłatą. Użyj [karty testowej Stripe](https://docs.stripe.com/testing) `4242 4242 4242 4242`, przyszłej daty i trzycyfrowego kodu. Sprawdź, czy Stripe CLI pokazał powiadomienie konta połączonego i odpowiedź HTTP 200 aplikacji. Wróć do okna widżetu i otwórz prywatny link zarządzania rezerwacją. Anuluj, sprawdź wynik oraz prowizję w Stripe. Powtórz próbę z linkiem obsługi i dostępnymi metodami.
6. W panelu Stripe porównaj zapisy transakcji na koncie platformy i wypożyczalni, w tym rzeczywiste obciążenie za obsługę płatności. Samo naliczenie prowizji 5% nie potwierdza, kto poniósł opłatę. W razie braku danych pozostaw tę kwestię otwartą.

Zmiana `PAYMENT_PROVIDER` na `simulator` przy zachowaniu pozostałych ustawień i tej samej bazy dotyczy nowych prób. Zachowaj nasłuch i konfigurację Stripe do rozliczenia wcześniejszych płatności. Przy nieznanym wyniku zwrotu przez 23 godziny aplikacja wstrzymuje automatyczne ponowienie zlecenia. Przed dalszym działaniem sprawdź identyfikator żądania w metadanych zwrotu w panelu Stripe.

Testy `npm test` oraz `npm run test:browser` nie wymagają sekretów. Odpowiedzi Stripe w testach są lokalne. Wynik próby z kontem testowym zapisz oddzielnie w [zgłoszeniu #31](https://github.com/chwkrz-spec/bike-booking-app/issues/31) bez sekretów ani prywatnych linków.

## Wynik sprawdzenia środowiska testowego, 16 grudnia 2026

**Stan sprzed poprawki Checkout.** Późniejsza [próba kartowa 100/40 PLN](stripe-results.md#wyniki-po-stronie-stripe) zakończyła się powodzeniem. Poniższe ograniczenia kont dotyczą pierwszego sprawdzenia.

- Stripe API przyjęło testowy klucz platformy i zwróciło `livemode=false`. Uprawnienie `blik_payments` platformy i obu polskich kont połączonych jest nieaktywne lub nieprzyznane. Po przygotowaniu konta kartę można sprawdzić z `STRIPE_BLIK=0`.
- Oba polskie konta testowe mają nieaktywne `card_payments` i status `requirements.past_due`. Stripe wymaga typu działalności, adresu witryny oraz testowych danych przedstawiciela: imienia i nazwiska, daty urodzenia, narodowości, adresu, e-maila i telefonu. Dla jednego konta wymaga też opisu produktu. Właściciel może dokończyć konfigurację wybranego konta w panelu testowym.
- Stripe CLI 1.56.4 dla macOS ARM uruchomił testowy nasłuch kont połączonych i wydał osobny sekret podpisu. W konfiguracji lokalnej brakowało prawidłowych ustawień `STRIPE_CONNECTED_ACCOUNT` i `STRIPE_WEBHOOK_SECRET`. Dostarczenie podpisanego zdarzenia do aplikacji pozostaje do sprawdzenia po konfiguracji konta.
- Lokalny widżet odpowiedział HTTP 200 na [porcie 3036](http://127.0.0.1:3036/) z osobną bazą SQLite w trybie symulatora. Płatność, zwrot i obciążenie za obsługę płatności pozostają do sprawdzenia w Stripe.

### BLIK: przeszkoda i ponowienie

Wynik BLIKA jest **nieweryfikowalny**: kontrola z 16 grudnia 2026 wykazała nieaktywne lub nieprzyznane `blik_payments` zarówno na platformie, jak i na obu sprawdzonych polskich kontach połączonych. Nie wykonano testowej płatności BLIK ani próby jej odrzucenia.

Kontrola z 17 grudnia wykazała już aktywne `blik_payments` dla wybranego konta połączonego. Uprawnienie po stronie platformy pozostawało nieaktywne, więc próby kartowe wykonano z `STRIPE_BLIK=0`.

Ponów kontrolę po aktywacji `blik_payments` na platformie i wybranym koncie połączonym oraz po usunięciu zaległych wymagań konta i aktywacji `card_payments` oraz `charges_enabled`. Uruchom ponownie preflight i skonfiguruj nasłuch podpisanych powiadomień. Dopiero gdy BLIK jest aktywny po obu stronach, ustaw `STRIPE_BLIK=1`, wykonaj płatność testową w PLN i sprawdź pojedyncze potwierdzenie oraz brak potwierdzenia po odrzuceniu. Zapisz wynik bez sekretów i prywatnych linków. Do czasu spełnienia warunków używaj `STRIPE_BLIK=0`.
