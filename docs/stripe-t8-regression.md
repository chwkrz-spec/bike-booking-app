# Porównanie rozliczeń kartowych (#40)

**Stan lokalny**. Polecenie `node --test test/stripe.test.js test/stripe-settlement.test.js` sprawdza historię zwrotów i kwoty w panelu właściciela z lokalnymi odpowiedziami Stripe. Każdy z trzech przypadków przeszedł od oczekiwania do zakończenia zwrotu. Aplikacja zleciła korektę prowizji.

## Odbiór w Stripe

| Kryterium #40 | Wynik |
| --- | --- |
| A. Anulowanie przez prywatny link | **Zaliczone kartą.** Z wpłaty 100 PLN zwrócono raz 40 PLN. Stripe potwierdził korektę prowizji z 5 do 3 PLN. [Podział kwot](stripe-results.md#wyniki-po-stronie-stripe) |
| B. Pełny zwrot przez obsługę (ADR-0004) | **Zaliczone w środowisku testowym Stripe (sandbox).** Właściciel potwierdził pełny zwrot z inicjatywy wypożyczalni na osobnej rezerwacji. |
| C. Usunięcie pozycji przy odbiorze (ADR-0005) | **Zaliczone w środowisku testowym Stripe.** Właściciel potwierdził zwrot za usunięcie sprzętu przy odbiorze na kolejnej rezerwacji. |
| Historia, stany zwrotów i opłaty obu kont | W A ustawienie `controller.fees.payer = application` wskazuje platformę jako płatnika zgodnie z ADR-0001. Wypożyczalni potrącono prowizję platformy. W lokalnym przebiegu porównano historię i stany dla A, B i C. Dla B i C źródłem wyniku w Stripe jest potwierdzenie właściciela. Brak danych o szczegółowych ruchach salda i stanach pośrednich dla B i C oraz o kwotach opłat Stripe dla wszystkich trzech prób. |

Właściciel potwierdził wykonanie prób B i C 17 grudnia 2026 r. na odrębnej instancji aplikacji z osobną bazą SQLite.

## Instrukcja powtórzenia prób

Po [konfiguracji konta i nasłuchu](stripe-connect-sandbox.md) użyj trzech osobnych rezerwacji godzinnych z widżetu. Każdą opłać kartą testową na 100 zł. Sprawdź potwierdzenie płatności przed wykonaniem danej czynności. Poniżej podano oczekiwane kwoty w PLN przed opłatami operatora. W każdej parze pierwsza kwota dotyczy wypożyczalni, druga platformy. Początkowy podział wynosi 95 / 5.

| Próba | Zwrot dla osoby wynajmującej sprzęt | Obciążenia obu stron | Pozostaje obu stronom |
| --- | ---: | ---: | ---: |
| A. Prywatny link | 40 | 38 / 2 | 57 / 3 |
| B. Anulowanie przez obsługę | 100 | 95 / 5 | 0 / 0 |
| C. Zmiana przy odbiorze | 10 | 9,50 / 0,50 | 85,50 / 4,50 |

1. A i B. Ustaw odbiór za mniej niż dobę oraz 100 zł za godzinę bez tańszych stawek. Przed zapłatą sprawdź zapisane warunki późnego anulowania (40% w tej próbie). W A anuluj prywatnym linkiem. W B anuluj w panelu obsługi z inicjatywy wypożyczalni i sprawdź pełny zwrot zgodnie z [ADR-0004](adr/0004-preserve-booked-cancellation-policy.md).
2. C. Ustaw rower za 80 zł za godzinę oraz dwa dostępne kaski po 10 zł za rezerwację. Zarezerwuj rower i oba kaski. Przy odbiorze po uzgodnieniu z osobą wynajmującą sprzęt usuń jeden kask, wybierz jego opłatę i potwierdź podgląd na 10 zł. Sprawdź pozostawienie roweru i jednego kasku w tej samej rezerwacji, zwolnienie drugiego kasku oraz zapis osoby zatwierdzającej i pozycji zgodnie z [ADR-0005](adr/0005-amend-prepaid-bookings-at-pickup.md).
3. Dla każdej próby zanotuj godzinę i numer rezerwacji. Porównaj zmianę sum w panelu właściciela oraz historię zwrotów z odpowiadającą płatnością i zwrotem na koncie wypożyczalni. Zwrot oczekujący lub nieudany nie zwiększa sumy zakończonych zwrotów. Przy nieznanym wyniku sprawdź powiązanie przez metadane `request_id` przed kolejnym działaniem.
4. W historii salda obu kont dopasuj do płatności zapisy prowizji, jej korekty, zwrotu i osobno opłat operatora. Zapisz kwoty brutto, opłaty, ewentualne zwroty opłat i kwoty netto dla każdego konta. Porównaj sumę netto po dodaniu poniesionych opłat i odjęciu zwróconych opłat z ostatnią kolumną. Nie licz korekty prowizji dwukrotnie.
5. W #40 dla A, B i C wpisz stany aplikacji i Stripe, kwoty obu stron, opłaty oraz różnice bez danych osób wynajmujących sprzęt, sekretów i prywatnych linków. Oceń założenie [ADR-0001](adr/0001-rental-business-as-seller.md) o koszcie operatora po stronie platformy. Obciążenie wyłącznie platformy oznacza zgodność w tej próbie, koszt po stronie wypożyczalni oznacza rozbieżność. Jeśli brak widocznego kosztu lub powiązania z płatnością, wpisz „brak danych”. Sama prowizja 5 zł nie rozstrzyga tej kwestii.
