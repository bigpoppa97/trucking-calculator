# Grafik podwykonawców ← tablica (makro)

Od 07.12.2026 zlecenia z tablicy trafiają same do pliku „Grafik podwykonawców makro.xlsm”.

## Jak to działa

- Makro w pliku pobiera z tablicy zlecenia tygodnia i wpisuje je do arkusza tego tygodnia, w kolumnach auta (po numerze ciągnika w wierszu 1):
  - dzień załadunku: „Kraków, Katowice - załadunek” | obrót | km | obrót podwykonawcy | zysk,
  - dzień rozładunku: „Budapeszt - rozładunek”.
  - Przepinka: „Katowice - przepinka do KN…” u auta oddającego i „Katowice - przepinka od KN…” (z kwotą) u przejmującego.
  - Km = z ładunkiem + pusty dojazd (`=1080+390`). Zysk = `=obrót-podwykonawca`, a przy promie dodatkowo `-kwota promu`.
  - Rozładunek i załadunek w tym samym miejscu i dniu: jeden wpis „Frankfurt - rozładunek, załadunek” z kwotami nowego zlecenia (od 08.12.2026).
  - Doładunek: „… - doładunek do 79-…” (km 0). Anulacja płatna: „A - B - anulacja płatna” (kwoty, km 0). Zlecenie wstępne z dopiskiem „(wstępne)”.
- Kolejność w dniu: najpierw rozładunek poprzedniego zlecenia, potem załadunek, a na końcu rozładunek zlecenia załadowanego tego samego dnia. Makro układa swoje wpisy w tej kolejności w wierszach wolnych albo zajętych przez siebie; wpisy ręczne stoją, gdzie stoją (od 11.12.2026). Gdy brakuje miejsca, makro nic nie nadpisuje, tylko pokazuje wpis w „Nie zmieściło się”.
- Zlecenia nadpisuje tablica: zmiana kwoty, dnia albo auta w aplikacji lub na tablicy przenosi się do grafiku, a anulowane zlecenie znika.
- Komórek, których makro nie wpisało (pauzy, notatki, pozycje, zmiany kierowcy), makro nie rusza.
- **Zlecenie, w którym ktoś coś zmienił ręcznie, zostaje tak, jak jest.** Makro już go nie aktualizuje, nie przesuwa i nie usuwa, także gdy ktoś skasował jego wpis. To samo dotyczy pozostałych wpisów tego zlecenia (np. rozładunku).
- Arkusz bieżącego tygodnia makro zakłada samo: kopia ostatniego tygodnia z nagłówkami aut, bez wpisów, z datami, nazwa `Tydzien_51_(2026)`. Arkusz następnego tygodnia powstaje, gdy są w nim zlecenia. Tydzień rozpoznaje po dacie poniedziałku w **A5**, a pozostałe daty w kolumnie A poprawia samo.
- Makro obsługuje poprzedni, bieżący i następny tydzień. Tygodni sprzed 07.12.2026 nie rusza.
- Działa tylko na komputerze biurowym (`ZETLOG015-PC`), gdy serwer tablicy jest włączony. Uruchamia się samo po otwarciu pliku i co 10 minut, póki plik jest otwarty. Na pasku stanu Excela pokazuje „Tablica 10:20: zmian 3”. Ręcznie: **Alt+F8 → TablicaTeraz** (z podsumowaniem i uwagami).
- U kolegów (inne komputery) makro nic nie robi. Widzą wpisy po zapisaniu pliku w OneDrive.
- Co wpisało makro, pamięta ukryty arkusz `_tablica`. Nie usuwaj go: bez niego makro uzna swoje wpisy za cudze.
- Wpisy pojawiają się po imporcie eksportu na tablicę (tablica jest źródłem).

## Instalacja (raz, na komputerze biurowym)

1. Otwórz plik w **desktopowym Excelu** (nie w przeglądarce) i włącz makra, jeśli Excel zapyta.
2. W ostatnim arkuszu (tydzień 50) wpisz w **A5** datę `07.12.2026` i usuń ręcznie wpisane zlecenia (pauzy i notatki zostaw).
3. **Alt+F11** → menu *Plik → Importuj plik…* → `Tablica.bas`. W drzewku pojawi się moduł „Tablica”.
4. W drzewku dwuklik **Ten_skoroszyt** → zastąp całą zawartość tekstem z `Ten_skoroszyt.txt` (obecne `Workbook_NewSheet` i `RunAddButtons` są w nim bez zmian, dochodzą `Workbook_Open` i `Workbook_BeforeClose`).
5. *Debug → Compile VBAProject* (nie powinno być komunikatu), zamknij edytor, zapisz plik.
6. **Alt+F8 → TablicaTeraz → Uruchom.** Powinno pokazać „Tablica …: zmian N”, a tydzień 50 powinien się wypełnić.

Przy kolejnym otwarciu pliku makro uruchomi się samo.

## Ustawienia (na górze modułu „Tablica”)

- `START_MONDAY` – od którego tygodnia makro pracuje (`2026-12-07`).
- `AUTO_MINUTES` – co ile minut (10).
- `OFFICE_PC` – nazwa komputera biurowego.
- `TABLICA_URL` – adres tablicy (`http://127.0.0.1:3001/...`).

## Po stronie tablicy

`GET /api/grafik/week?day=RRRR-MM-DD`: zlecenia tygodnia w formacie tekstowym (opis w `src/board/grafikExport.ts`). Bez logowania, ale tylko z samego komputera biurowego: zapytanie przez tunel Cloudflare albo z innym adresem dostaje 403.
