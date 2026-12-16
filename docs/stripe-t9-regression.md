# Niezawodność płatności Stripe (#41)

## Próba lokalna

Uruchom `node --test test/stripe-reliability.test.js test/stripe.test.js`. Aplikacja przyjmuje żądania HTTP. Odpowiedzi Stripe i podpisane powiadomienia pochodzą z lokalnego symulatora Stripe w testach.

- Widżet i link obsługi po terminie zwalniają ostatnią sztukę. Po zajęciu jej przez kolejną osobę późna wpłata powoduje jeden pełny zwrot 100 PLN. Ten sam wynik obowiązuje w chwili odbioru oraz po zastąpieniu linku obsługi.
- Odczyt opłaconej sesji po terminie pozwala potwierdzić dostępny wybór przed odbiorem bez powrotu przeglądarki. Późniejsze powiadomienia o wpłacie i starsze o braku wpłaty pozostawiają jedną rezerwację.
- Test zwrotu po anulowaniu sprawdza ponowienie z tym samym kluczem po utracie odpowiedzi i ponownym uruchomieniu aplikacji.

## Do sprawdzenia na koncie testowym po #36

Powtórz oba kanały według [instrukcji](stripe-connect-sandbox.md). Zamknij stronę po zapłacie, opóźnij dostarczenie powiadomienia do czasu po terminie i uruchom ponownie aplikację. Porównaj stan rezerwacji, liczbę dostarczonych wiadomości oraz zwroty w panelu Stripe przed ponowieniem zdarzenia i po nim. Sprawdź również odmowę, ponowienie płatności i zamknięcie nieopłaconych sesji. Zapisz wyniki osobno dla karty i dostępnego BLIKA.

Próby lokalne nie potwierdzają dostarczenia e-maili ani rozliczeń operatora. Jeśli po terminie sesja nadal oczekuje na płatność lub Stripe nie odpowiada, aplikacja ponawia odczyt. Link do dokończenia rezerwacji czeka na wynik. Sukces może potwierdzić kolejny odczyt lub podpisane powiadomienie. Ponowny wybór jest możliwy po potwierdzonym wygaśnięciu nieopłaconej sesji lub ostatecznej odmowie płatności.
