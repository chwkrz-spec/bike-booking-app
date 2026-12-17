# Niezawodność płatności Stripe (#41)

## Próba lokalna

Uruchom `node --test test/stripe-reliability.test.js test/stripe.test.js`. Aplikacja przyjmuje żądania HTTP. Odpowiedzi Stripe i podpisane powiadomienia pochodzą z lokalnego symulatora Stripe w testach.

- Widżet i link obsługi po terminie zwalniają ostatnią sztukę. Po zajęciu jej przez kolejną osobę późna wpłata powoduje jeden pełny zwrot 100 PLN. Ten sam wynik obowiązuje w chwili odbioru oraz po zastąpieniu linku obsługi.
- Odczyt opłaconej sesji po terminie pozwala potwierdzić dostępny wybór przed odbiorem bez powrotu przeglądarki. Późniejsze powiadomienia o wpłacie i starsze o braku wpłaty pozostawiają jedną rezerwację.
- Test zwrotu po anulowaniu sprawdza ponowienie z tym samym kluczem po utracie odpowiedzi i ponownym uruchomieniu aplikacji.

## Odbiór na koncie testowym Stripe, 17 grudnia 2026

Próby wykonano kartą na polskim koncie połączonym (connected account) Stripe, z osobną bazą SQLite dla każdego scenariusza. Zegar aplikacji przyspieszał upływ lokalnego terminu. Podpisane zdarzenia przechwycono przez Stripe CLI, a test przekazywał je do aplikacji po wybranej przerwie i po restarcie. Awarię symulowano przez odcięcie wybranych odpowiedzi Stripe od aplikacji. Wiadomości liczono w lokalnej skrzynce testowej, z zapisem każdej próby wysłania.

| Scenariusz | Widżet rezerwacji | Prywatny link obsługi |
| --- | --- | --- |
| Nieopłacona sesja po terminie i restarcie | Stripe oznaczył sesję jako wygasłą, rower znów dostępny, zero rezerwacji | Ten sam wynik |
| Późna wpłata, pełna dostępność i przyszły odbiór | Po zamknięciu strony bez powrotu aplikacja odczytała wpłatę ze Stripe po restarcie. Jedna rezerwacja, jedno potwierdzenie, zero zwrotów po ponowieniu podpisanego zdarzenia | Ten sam wynik |
| Późna wpłata i konflikt o ostatni rower | Zero rezerwacji, jeden pełny zwrot 100 PLN i jedna wiadomość o wyniku | Ten sam wynik |
| Wpłata po minięciu terminu odbioru przy wolnym sprzęcie | Zero rezerwacji i jeden pełny zwrot 100 PLN | Ten sam wynik |
| Zastąpiony link opłacony po podmianie | — | Jeden pełny zwrot 100 PLN i jedna wiadomość o wyniku. Nowy link nadal ważny |
| Odrzucona karta i ponowienie | Po odmowie nie powstała rezerwacja. Ponowienie w tej samej sesji powiodło się | Ten sam wynik |

W scenariuszu konfliktu w widżecie Stripe przyjął zwrot, a aplikacja utraciła odpowiedź. Po restarcie odtworzyła wynik tego samego zwrotu. Powtórzenie powiadomienia i późniejsze dostarczenie go po potwierdzeniu przez odczyt Stripe nie dodało rezerwacji, wiadomości ani zwrotu. Zdarzenie o starszym stanie tej samej sesji pokrywa osobny test lokalny.

BLIK był nieweryfikowalny. Konto połączone miało aktywne `blik_payments`, ale platforma nadal nie miała aktywnego uprawnienia. [Warunki ponowienia](stripe-connect-sandbox.md#blik-przeszkoda-i-ponowienie)

## Jak powtórzyć próbę na koncie testowym

Powtórz oba kanały według [instrukcji](stripe-connect-sandbox.md). Zamknij stronę po zapłacie, opóźnij dostarczenie powiadomienia do czasu po terminie i uruchom ponownie aplikację. Porównaj stan rezerwacji, liczbę dostarczonych wiadomości oraz zwroty w panelu Stripe przed ponowieniem zdarzenia i po nim. Sprawdź również odmowę, ponowienie płatności i zamknięcie nieopłaconych sesji. Zapisz wyniki osobno dla karty i dostępnego BLIKA.

Próby lokalne nie potwierdzają dostarczenia e-maili ani rozliczeń operatora. Jeśli po terminie sesja nadal oczekuje na płatność lub Stripe nie odpowiada, aplikacja ponawia odczyt. Link do dokończenia rezerwacji czeka na wynik. Sukces może potwierdzić kolejny odczyt lub podpisane powiadomienie. Ponowny wybór jest możliwy po potwierdzonym wygaśnięciu nieopłaconej sesji lub ostatecznej odmowie płatności.
