'use strict';

/**
 * Polish (pl) content for every email template PicPeak seeds (gallery,
 * customer account, photo sales, PicTransfer, website, system and CRM:
 * quotes, invoices, contracts, bookings, documents, event reminders),
 * keyed by template_key.
 *
 * The boot seeders (crm-, contract-, event-reminder- and galleryDelivery-
 * Templates.js) and the runtime self-heal (emailTemplateUpgrade.js) insert
 * it with every template they create (fresh installs). Migration 401 fills the same text in for
 * templates that already exist (upgrades), from its own snapshot
 * (migrations/core/snapshots/401_pl_email_templates.js), so a change here
 * reaches existing installs only through a new migration. Neither ever
 * overwrites a pl row that has content. Every {{token}} and {{#if}} block
 * matches the English template.
 */
const PL_EMAIL_TEMPLATES = {
  admin_invitation: {
    subject: 'Zaproszenie do PicPeak w roli: {{role_name}}',
    body_html: `
<h2>Witamy w PicPeak!</h2>

<p>Otrzymujesz zaproszenie do platformy udostępniania zdjęć PicPeak w roli <strong>{{role_name}}</strong>.</p>

<div style="background-color: #f0f8ff; border-left: 4px solid #5C8762; padding: 20px; margin: 20px 0; border-radius: 4px;">
  <p style="margin: 0;"><strong>Twoja rola:</strong> {{role_name}}</p>
  <p style="margin: 10px 0 0 0;">Ta rola daje dostęp do zarządzania platformą udostępniania zdjęć i jej administrowania.</p>
</div>

<p>Aby przyjąć zaproszenie i skonfigurować konto, kliknij przycisk poniżej:</p>

<div style="text-align: center; margin: 30px 0;">
  <a href="{{invite_link}}" style="display: inline-block; padding: 14px 35px; background-color: #5C8762; color: white; text-decoration: none; border-radius: 5px; font-weight: 600; font-size: 16px;">Przyjmij zaproszenie</a>
</div>

<div style="background-color: #fff3cd; border: 1px solid #ffeaa7; color: #856404; padding: 15px; border-radius: 4px; margin: 20px 0;">
  <p style="margin: 0;"><strong>Ważne:</strong> to zaproszenie wygasa <strong>{{expires_at}}</strong>. Przyjmij je przed tą datą.</p>
</div>

<p>Jeśli nie spodziewałeś(-aś) się tego zaproszenia lub uważasz, że trafiło do Ciebie przez pomyłkę, możesz po prostu zignorować tę wiadomość.</p>

<p style="color: #666; font-size: 13px; margin-top: 30px;">
  Jeśli przycisk nie działa, skopiuj ten link i wklej go w przeglądarce:<br>
  <a href="{{invite_link}}" style="color: #5C8762; word-break: break-all;">{{invite_link}}</a>
</p>

<p>Pozdrawiamy,<br>
Zespół PicPeak</p>`,
    body_text: 'Witamy w PicPeak!\n\nOtrzymujesz zaproszenie do platformy udostępniania zdjęć PicPeak w roli {{role_name}}.\n\nTwoja rola: {{role_name}}\nTa rola daje dostęp do zarządzania platformą udostępniania zdjęć i jej administrowania.\n\nAby przyjąć zaproszenie i skonfigurować konto, otwórz ten link:\n{{invite_link}}\n\nWAŻNE: to zaproszenie wygasa {{expires_at}}. Przyjmij je przed tą datą.\n\nJeśli nie spodziewałeś(-aś) się tego zaproszenia lub uważasz, że trafiło do Ciebie przez pomyłkę, możesz po prostu zignorować tę wiadomość.\n\nPozdrawiamy,\nZespół PicPeak',
  },
  admin_password_reset: {
    subject: 'Twoje hasło administratora PicPeak zostało zresetowane',
    body_html: `
<h2>Powiadomienie o zresetowaniu hasła</h2>

<p>Dzień dobry, <strong>{{username}}</strong>,</p>

<p>Administrator systemu zresetował Twoje hasło administratora w PicPeak.</p>

<div style="background-color: #f9f9f9; padding: 20px; border-radius: 8px; margin: 20px 0;">
  <h3 style="margin-top: 0;">Twoje nowe dane logowania:</h3>
  <ul style="list-style: none; padding: 0;">
    <li style="margin-bottom: 10px;"><strong>Nazwa użytkownika:</strong> {{username}}</li>
    <li style="margin-bottom: 10px;"><strong>Hasło tymczasowe:</strong> <code style="background-color: #e9ecef; padding: 4px 8px; border-radius: 4px; font-family: monospace; font-size: 14px;">{{new_password}}</code></li>
  </ul>
</div>

<div style="background-color: #fee; border: 1px solid #fcc; color: #c33; padding: 20px; border-radius: 8px; margin: 20px 0;">
  <p style="margin: 0; font-weight: bold; font-size: 16px;">Informacja o bezpieczeństwie</p>
  <ul style="margin: 10px 0 0 0; padding-left: 20px;">
    <li>To hasło tymczasowe. Zmień je od razu po zalogowaniu.</li>
    <li>Nigdy nikomu nie udostępniaj swojego hasła.</li>
    <li>Jeśli nie prosiłeś(-aś) o zresetowanie hasła, natychmiast skontaktuj się z administratorem systemu.</li>
  </ul>
</div>

<p>Aby zalogować się do panelu administracyjnego, kliknij przycisk poniżej:</p>

<div style="text-align: center; margin: 30px 0;">
  <a href="{{admin_login_url}}" style="display: inline-block; padding: 14px 35px; background-color: #5C8762; color: white; text-decoration: none; border-radius: 5px; font-weight: 600; font-size: 16px;">Zaloguj się</a>
</div>

<p style="color: #666; font-size: 13px;">Po zalogowaniu przejdź do ustawień profilu i zmień hasło na bezpieczne, znane tylko Tobie.</p>

<p>Pozdrawiamy,<br>
Zespół PicPeak</p>`,
    body_text: 'Powiadomienie o zresetowaniu hasła\n\nDzień dobry, {{username}},\n\nAdministrator systemu zresetował Twoje hasło administratora w PicPeak.\n\nTwoje nowe dane logowania:\n- Nazwa użytkownika: {{username}}\n- Hasło tymczasowe: {{new_password}}\n\nINFORMACJA O BEZPIECZEŃSTWIE:\n- To hasło tymczasowe. Zmień je od razu po zalogowaniu.\n- Nigdy nikomu nie udostępniaj swojego hasła.\n- Jeśli nie prosiłeś(-aś) o zresetowanie hasła, natychmiast skontaktuj się z administratorem systemu.\n\nAby zalogować się do panelu administracyjnego, otwórz: {{admin_login_url}}\n\nPo zalogowaniu przejdź do ustawień profilu i zmień hasło na bezpieczne, znane tylko Tobie.\n\nPozdrawiamy,\nZespół PicPeak',
  },
  album_shipped: {
    subject: 'Twój album jest w drodze{{#if event_name}}: {{event_name}}{{/if}}',
    body_html: `<h2>Twój album jest w drodze</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Wysłaliśmy pocztą <strong>{{product_name}}</strong>{{#if event_name}} do „{{event_name}}”{{/if}}.</p>
<p>Numer przesyłki{{#if carrier_name}} ({{carrier_name}}){{/if}}: <strong>{{tracking_number}}</strong></p>
{{#if tracking_link}}<p style="text-align: center; margin: 30px 0;"><a href="{{tracking_link}}" class="button">Śledź przesyłkę</a></p>{{/if}}
{{#if portal_link}}<p style="font-size: 13px; color: #666;">Przesyłkę znajdziesz też w swoim portalu klienta: {{portal_link}}</p>{{/if}}
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nWysłaliśmy pocztą {{product_name}}{{#if event_name}} do „{{event_name}}”{{/if}}.\n\nNumer przesyłki{{#if carrier_name}} ({{carrier_name}}){{/if}}: {{tracking_number}}{{#if tracking_link}}\nŚledź przesyłkę: {{tracking_link}}{{/if}}{{#if portal_link}}\n\nTwój portal klienta: {{portal_link}}{{/if}}{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  archive_complete: {
    subject: 'Archiwizacja zakończona: {{event_name}}',
    body_html: `<h2>Archiwizacja zakończona</h2>
<p>Dzień dobry, {{host_name}},</p>
<p>Galeria zdjęć „{{event_name}}” została pomyślnie zarchiwizowana.</p>
<p><strong>Szczegóły archiwum:</strong></p>
<ul>
  <li>Data wydarzenia: {{event_date}}</li>
  <li>Data archiwizacji: {{archive_date}}</li>
  <li>Liczba zdjęć: {{photo_count}}</li>
  <li>Rozmiar archiwum: {{archive_size}}</li>
</ul>
<p>Archiwum jest bezpiecznie przechowywane i w razie potrzeby można je przywrócić.</p>
{{#if support_email}}<p>Masz pytania? Napisz do nas: <a href="mailto:{{support_email}}">{{support_email}}</a>.</p>{{/if}}`,
    body_text: 'Archiwizacja zakończona\n\nDzień dobry, {{host_name}},\n\nGaleria zdjęć „{{event_name}}” została pomyślnie zarchiwizowana.\n\nData wydarzenia: {{event_date}}\nData archiwizacji: {{archive_date}}\nLiczba zdjęć: {{photo_count}}\nRozmiar archiwum: {{archive_size}}\n\nArchiwum jest bezpiecznie przechowywane i w razie potrzeby można je przywrócić.\n\n{{#if support_email}}Masz pytania? Napisz do nas: {{support_email}}.{{/if}}',
  },
  backup_completed: {
    subject: 'Kopia zapasowa wykonana pomyślnie',
    body_html: `<h2>Kopia zapasowa wykonana</h2>
<p>Zaplanowana kopia zapasowa została pomyślnie wykonana.</p>
<p><strong>Podsumowanie:</strong></p>
<ul>
  <li>Początek: {{start_time}}</li>
  <li>Czas trwania: {{duration}}</li>
  <li>Zarchiwizowane pliki: {{files_count}}</li>
  <li>Łączny rozmiar: {{total_size}}</li>
  <li>Typ kopii: {{backup_type}}</li>
</ul>`,
    body_text: 'Kopia zapasowa wykonana\n\nZaplanowana kopia zapasowa została pomyślnie wykonana.\n\nPoczątek: {{start_time}}\nCzas trwania: {{duration}}\nZarchiwizowane pliki: {{files_count}}\nŁączny rozmiar: {{total_size}}\nTyp kopii: {{backup_type}}',
  },
  backup_failed: {
    subject: 'Kopia zapasowa nie powiodła się — wymagana natychmiastowa reakcja',
    body_html: `<h2>Kopia zapasowa nie powiodła się</h2>
<p>Zaplanowana kopia zapasowa nie powiodła się i wymaga natychmiastowej uwagi.</p>
<p><strong>Szczegóły błędu:</strong></p>
<ul>
  <li>Początek: {{start_time}}</li>
  <li>Typ kopii: {{backup_type}}</li>
  <li>Błąd: {{error_message}}</li>
</ul>
<p>Sprawdź logi systemowe, aby poznać szczegóły, i jak najszybciej rozwiąż problem.</p>`,
    body_text: 'Kopia zapasowa nie powiodła się\n\nZaplanowana kopia zapasowa nie powiodła się i wymaga natychmiastowej uwagi.\n\nPoczątek: {{start_time}}\nTyp kopii: {{backup_type}}\nBłąd: {{error_message}}\n\nSprawdź logi systemowe, aby poznać szczegóły.',
  },
  backup_verification_failed: {
    subject: 'Test przywracania kopii zapasowej nie powiódł się',
    body_html: `<h2>Kopia zapasowa nie przeszła testu przywracania</h2>
<p>PicPeak próbował przywrócić kopię zapasową do tymczasowej bazy danych i sprawdzić jej pliki. Test nie powiódł się, więc przywrócenie tej kopii może być niemożliwe.</p>
<ul>
  <li>Kopia: {{backup_label}}</li>
  <li>Data testu: {{checked_at}}</li>
  <li>Test: {{verification_level}}</li>
</ul>
<p><strong>Nieudane sprawdzenia:</strong></p>
<p>{{failed_checks}}</p>
<p>Pełny wynik znajdziesz w panelu administracyjnym w sekcji Kopia zapasowa &rarr; Integralność. Po usunięciu przyczyny wykonaj nową kopię zapasową.</p>`,
    body_text: 'Kopia zapasowa nie przeszła testu przywracania\n\nPicPeak próbował przywrócić kopię zapasową do tymczasowej bazy danych i sprawdzić jej pliki. Test nie powiódł się, więc przywrócenie tej kopii może być niemożliwe.\n\nKopia: {{backup_label}}\nData testu: {{checked_at}}\nTest: {{verification_level}}\n\nNieudane sprawdzenia:\n{{failed_checks}}\n\nPełny wynik znajdziesz w panelu administracyjnym w sekcji Kopia zapasowa > Integralność. Po usunięciu przyczyny wykonaj nową kopię zapasową.',
  },
  booking_request_admin: {
    subject: 'Nowa prośba o rezerwację: {{service_name}}, {{booking_date}}',
    body_html: `<h2>Nowa prośba o rezerwację</h2>
<p>{{client_name}} ({{client_email}}) prosi o <strong>{{service_name}}</strong> w dniu <strong>{{booking_date}}</strong> o <strong>{{booking_time}}</strong>. Szacunkowa cena: {{estimate}}.</p>
<p>Termin jest wstrzymany do {{hold_until}}. Zaakceptuj prośbę, aby utworzyć klienta, projekt i projekt oferty.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{admin_link}}" class="button">Otwórz prośbę {{reference}}</a></p>`,
    body_text: '{{client_name}} ({{client_email}}) prosi o {{service_name}} w dniu {{booking_date}} o {{booking_time}}. Szacunkowa cena: {{estimate}}.\n\nTermin jest wstrzymany do {{hold_until}}. Zaakceptuj prośbę, aby utworzyć klienta, projekt i projekt oferty.\n\nOtwórz: {{admin_link}}',
  },
  booking_request_declined: {
    subject: 'Twoja prośba o rezerwację {{reference}}',
    body_html: `<p>Dzień dobry, {{client_name}},</p>
<p>niestety nie możemy przyjąć rezerwacji <strong>{{service_name}}</strong> w dniu {{booking_date}} o {{booking_time}}.</p>
{{#if decline_reason}}<p>{{decline_reason}}</p>{{/if}}
{{#if deposit_refunded}}<p>Twoja zaliczka w wysokości {{deposit_refunded}} została zwrócona na Twoją kartę.</p>{{/if}}
{{#if deposit_refund_pending}}<p>Zaliczkę w wysokości {{deposit_refund_pending}} zwrócimy osobno.</p>{{/if}}
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{client_name}},\n\nniestety nie możemy przyjąć rezerwacji {{service_name}} w dniu {{booking_date}} o {{booking_time}}.{{#if decline_reason}}\n\n{{decline_reason}}{{/if}}{{#if deposit_refunded}}\n\nTwoja zaliczka w wysokości {{deposit_refunded}} została zwrócona na Twoją kartę.{{/if}}{{#if deposit_refund_pending}}\n\nZaliczkę w wysokości {{deposit_refund_pending}} zwrócimy osobno.{{/if}}{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  booking_request_received: {
    subject: 'Twoja prośba o rezerwację: {{service_name}}, {{booking_date}}',
    body_html: `<p>Dzień dobry, {{client_name}},</p>
<p>dziękujemy za prośbę. Zarezerwowaliśmy dla Ciebie <strong>{{service_name}}</strong> w dniu <strong>{{booking_date}}</strong> o <strong>{{booking_time}}</strong> do {{hold_until}}.</p>
<p>Szacunkowa cena: <strong>{{estimate}}</strong>. To cena orientacyjna: po zapoznaniu się z Twoją prośbą otrzymasz ofertę z ostateczną ceną.</p>
<p>Twój numer referencyjny: <strong>{{reference}}</strong></p>
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{client_name}},\n\ndziękujemy za prośbę. Zarezerwowaliśmy dla Ciebie {{service_name}} w dniu {{booking_date}} o {{booking_time}} do {{hold_until}}.\n\nSzacunkowa cena: {{estimate}}. To cena orientacyjna: po zapoznaniu się z Twoją prośbą otrzymasz ofertę z ostateczną ceną.\n\nTwój numer referencyjny: {{reference}}{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  contract_data_request: {
    subject: 'Uzupełnij swoje dane do umowy {{contract_number}}',
    body_html: `<h2>Umowa {{contract_number}}</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>zanim wyślemy Ci umowę {{contract_number}} do podpisu, potrzebujemy kilku Twoich danych, np. adresu.</p>
<p style="text-align: center; margin: 30px 0;">
  <a href="{{response_url}}" class="button">Uzupełnij moje dane</a>
</p>
<p style="font-size: 13px; color: #666;">Najpierw potwierdzisz swój adres e-mail kodem. Gdy podasz dane, umowa zostanie z nimi przygotowana i od razu będzie można ją przeczytać i podpisać.</p>`,
    body_text: 'Zanim wyślemy Ci umowę {{contract_number}} do podpisu, potrzebujemy kilku Twoich danych.\n\nOtwórz: {{response_url}}\n\nNajpierw potwierdzisz swój adres e-mail kodem; potem umowa zostanie przygotowana z Twoimi danymi i będzie można ją podpisać.',
  },
  contract_declined_admin_notification: {
    subject: 'Umowa {{contract_number}} odrzucona przez: {{signer_name}}',
    body_html: `<h2>Umowa odrzucona</h2><p>{{signer_name}} odrzucił(a) umowę <strong>{{contract_number}}</strong>.</p>
{{#if reason}}<p>Podany powód: {{reason}}</p>{{/if}}
<p style="text-align: center; margin: 30px 0;"><a href="{{admin_dashboard_url}}" class="button">Otwórz w panelu</a></p>
<p style="font-size: 13px; color: #666;">Linki do podpisu tej umowy już nie działają. Jeśli warunki mają się zmienić, utwórz nową umowę.</p>`,
    body_text: 'Umowa {{contract_number}} została odrzucona przez: {{signer_name}}.{{#if reason}} Powód: {{reason}}{{/if}} Otwórz: {{admin_dashboard_url}}',
  },
  contract_expired_admin_notification: {
    subject: 'Umowa {{contract_number}} wygasła bez podpisu',
    body_html: `<h2>Umowa wygasła</h2><p>Czas na podpisanie umowy <strong>{{contract_number}}</strong> minął, zanim podpisały ją wszystkie osoby. Złożone podpisy: {{signed_count}}.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{admin_dashboard_url}}" class="button">Otwórz w panelu</a></p>
<p style="font-size: 13px; color: #666;">Jej linki do podpisu już nie działają. Aby kontynuować, utwórz i wyślij nową umowę.</p>`,
    body_text: 'Czas na podpisanie umowy {{contract_number}} minął. Złożone podpisy: {{signed_count}}. Jej linki już nie działają; aby kontynuować, utwórz nową umowę. Otwórz: {{admin_dashboard_url}}',
  },
  contract_fully_signed: {
    subject: 'Umowa {{contract_number}} podpisana przez wszystkie strony',
    body_html: `<h2>Umowa {{contract_number}} — podpisana przez wszystkie strony</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Obie strony podpisały umowę {{contract_number}}{{#if title}} — „{{title}}”{{/if}}. W załączniku przesyłamy w pełni podpisany PDF do Twojej dokumentacji.</p>
<p style="font-size: 13px; color: #666;">To wiążąca podpisana kopia. Przechowuj ją razem z powiązaną ofertą i fakturami.</p>`,
    body_text: 'Umowa {{contract_number}} została podpisana przez obie strony. Podpisany PDF znajdziesz w załączniku.',
  },
  contract_sent: {
    subject: 'Umowa {{contract_number}} czeka na Twój podpis',
    body_html: `<h2>Umowa {{contract_number}}</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>W załączniku przesyłamy umowę {{contract_number}}{{#if title}} — „{{title}}”{{/if}}{{#if event_name}} dla „{{event_name}}”{{/if}}.</p>
<p>Możesz przejrzeć i podpisać umowę bezpośrednio w przeglądarce za pomocą linku poniżej:</p>
<p style="text-align: center; margin: 30px 0;">
  <a href="{{response_url}}" class="button">Przejrzyj i podpisz umowę</a>
</p>
<p>Lub otwórz pełną umowę:<br>
<span style="word-break: break-all; font-size: 13px;">{{response_url}}</span></p>
{{#if valid_until}}<p style="font-size: 13px; color: #666;">Prosimy o podpis do {{valid_until}}.</p>{{/if}}`,
    body_text: 'Umowa {{contract_number}}\n\nDzień dobry, {{customer_name}},\n\nprzejrzyj i podpisz umowę {{contract_number}}.\n\nOtwórz: {{response_url}}\n\n{{#if valid_until}}Prosimy o podpis do {{valid_until}}.{{/if}}',
  },
  contract_signature_received: {
    subject: 'Otrzymaliśmy Twój podpis pod umową {{contract_number}}',
    body_html: `<h2>Podpis otrzymany</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Twój podpis pod umową {{contract_number}}{{#if title}} — „{{title}}”{{/if}} został zapisany {{signed_at}}.</p>
<p>Gdy wszystkie osoby podpiszą umowę{{#if issuer_name}}, a {{issuer_name}} złoży kontrasygnatę{{/if}}, otrzymasz e-mailem ostateczną umowę i certyfikat podpisu.</p>
<p style="font-size: 13px; color: #666;">Jeśli to nie Ty podpisałeś(-aś) tę umowę, od razu odpowiedz na tę wiadomość.</p>`,
    body_text: 'Twój podpis pod umową {{contract_number}} został zapisany {{signed_at}}. Gdy wszyscy podpiszą, otrzymasz e-mailem ostateczną umowę i certyfikat podpisu. Jeśli to nie Ty ją podpisałeś(-aś), od razu odpowiedz na tę wiadomość.',
  },
  contract_signature_reminder: {
    subject: 'Przypomnienie: umowa {{contract_number}} czeka na Twój podpis',
    body_html: `<h2>Umowa {{contract_number}}</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>umowa {{contract_number}}{{#if title}} — „{{title}}”{{/if}} nadal czeka na Twój podpis.</p>
<p style="text-align: center; margin: 30px 0;">
  <a href="{{response_url}}" class="button">Przejrzyj i podpisz umowę</a>
</p>
<p style="font-size: 13px; color: #666;">To nowy link. Linki z wcześniejszych wiadomości dotyczących tej umowy już nie działają.</p>
{{#if valid_until}}<p style="font-size: 13px; color: #666;">Prosimy o podpis do {{valid_until}}.</p>{{/if}}`,
    body_text: 'Umowa {{contract_number}} nadal czeka na Twój podpis.\n\nOtwórz: {{response_url}}\n\nTo nowy link; linki z wcześniejszych wiadomości już nie działają.{{#if valid_until}} Prosimy o podpis do {{valid_until}}.{{/if}}',
  },
  contract_signed_admin_notification: {
    subject: 'Umowa {{contract_number}} podpisana przez {{customer_email}}',
    body_html: `<h2>Umowa podpisana</h2><p>{{signed_customer_name}} ({{customer_email}}) właśnie podpisał(a) umowę <strong>{{contract_number}}</strong>.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{admin_dashboard_url}}" class="button">Otwórz w panelu</a></p>
<p style="font-size: 13px; color: #666;">Podpisany PDF i dowody podpisu (wpisane imię i nazwisko, IP, znacznik czasu, obraz podpisu, jeśli był rysowany) są dostępne na stronie szczegółów umowy. Aby umowa była w pełni wiążąca, złóż kontrasygnatę lub prześlij kopię podpisaną odręcznie.</p>`,
    body_text: 'Umowa {{contract_number}} podpisana przez {{signed_customer_name}} ({{customer_email}}). Otwórz: {{admin_dashboard_url}}',
  },
  contract_signing_code: {
    subject: 'Twój kod do umowy {{contract_number}}: {{code}}',
    body_html: `<h2>Twój kod</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Wpisz ten kod, aby otworzyć umowę {{contract_number}}:</p>
<p style="font-size: 30px; font-weight: bold; letter-spacing: 8px; text-align: center; margin: 24px 0;">{{code}}</p>
<p style="font-size: 13px; color: #666;">Kod jest ważny przez {{ttl_minutes}} min. Jeśli o niego nie prosiłeś(-aś), możesz zignorować tę wiadomość.</p>`,
    body_text: 'Twój kod do umowy {{contract_number}}: {{code}}\n\nKod jest ważny przez {{ttl_minutes}} min. Jeśli o niego nie prosiłeś(-aś), możesz zignorować tę wiadomość.',
  },
  contract_signing_suspicious_admin_notification: {
    subject: 'Nietypowa aktywność na linkach do podpisu umów',
    body_html: `<h2>Nietypowa aktywność na linkach do podpisu</h2>
<p>W godzinie od {{hour}} strony podpisu zarejestrowały <strong>{{count}}</strong> zdarzeń typu <code>{{kind}}</code> z jednego źródła{{#if contract_number}} dla umowy {{contract_number}}{{/if}} — próg alarmowy wynosi {{limit}}.</p>
<p>Może to oznaczać, że ktoś próbuje linków lub kodów, których nie otrzymał. Same linki pozostają chronione kodami i limitami prób; nic nie zostało ujawnione. Jeśli to się powtarza, sprawdź stronę Stan systemu i logi reverse proxy.</p>
<p style="font-size: 13px; color: #666;">Otrzymasz najwyżej jedno takie powiadomienie na typ na godzinę. Progi znajdziesz w Ustawienia → CRM → Umowy.</p>`,
    body_text: 'W godzinie od {{hour}} strony podpisu zarejestrowały {{count}} zdarzeń typu {{kind}} z jednego źródła{{#if contract_number}} dla umowy {{contract_number}}{{/if}} (próg {{limit}}). Nic nie zostało ujawnione; jeśli to się powtarza, sprawdź Stan systemu.',
  },
  customer_document_access_alert_admin: {
    subject: 'Powtarzane próby dostępu do dokumentów innych klientów: {{customer_name}}',
    body_html: `<h2>Nietypowy dostęp do dokumentów</h2>
<p>W ciągu ostatniej godziny {{customer_name}} poprosił(a) portal o {{attempt_count}} dokumentów należących do innych klientów. Wszystkie żądania zostały odrzucone.</p>
<p>Może to być nieaktualny link, ale tak też wygląda zgadywanie numerów dokumentów. Jeśli to się powtarza, możesz dezaktywować konto w karcie klienta.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{admin_link}}" class="button">Otwórz kartę klienta</a></p>`,
    body_text: 'W ciągu ostatniej godziny {{customer_name}} poprosił(a) portal o {{attempt_count}} dokumentów należących do innych klientów. Wszystkie żądania zostały odrzucone.\n\nMoże to być nieaktualny link, ale tak też wygląda zgadywanie numerów dokumentów. Jeśli to się powtarza, możesz dezaktywować konto w karcie klienta.\n\n{{admin_link}}',
  },
  customer_document_request_reminder: {
    subject: 'Przypomnienie: {{request_title}}',
    body_html: `<h2>Nadal potrzebne</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Wciąż czekamy na: <strong>{{request_title}}</strong>. Prześlij to w swoim portalu klienta.</p>
{{#if request_note}}<p>{{request_note}}</p>{{/if}}
{{#if due_date}}<p>Prosimy o przesłanie do {{due_date}}.</p>{{/if}}
<p style="text-align: center; margin: 30px 0;"><a href="{{upload_link}}" class="button">Prześlij dokument</a></p>
<p style="font-size: 13px; color: #666;">Jeśli już to wysłałeś(-aś), możesz zignorować to przypomnienie.</p>
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nWciąż czekamy na: {{request_title}}. Prześlij to w swoim portalu klienta.{{#if request_note}}\n\n{{request_note}}{{/if}}{{#if due_date}}\n\nProsimy o przesłanie do {{due_date}}.{{/if}}\n\nPrześlij: {{upload_link}}\n\nJeśli już to wysłałeś(-aś), możesz zignorować to przypomnienie.{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  customer_document_requested: {
    subject: 'Prosimy o przesłanie dokumentu: {{request_title}}',
    body_html: `<h2>Potrzebny jest dokument</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Prześlij w swoim portalu klienta następujący dokument: <strong>{{request_title}}</strong>.</p>
{{#if request_note}}<p>{{request_note}}</p>{{/if}}
{{#if due_date}}<p>Prosimy o przesłanie do {{due_date}}.</p>{{/if}}
<p style="text-align: center; margin: 30px 0;"><a href="{{upload_link}}" class="button">Prześlij dokument</a></p>
<p style="font-size: 13px; color: #666;">Najpierw poprosimy Cię o zalogowanie.</p>
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nPrześlij w swoim portalu klienta następujący dokument: {{request_title}}.{{#if request_note}}\n\n{{request_note}}{{/if}}{{#if due_date}}\n\nProsimy o przesłanie do {{due_date}}.{{/if}}\n\nPrześlij: {{upload_link}}\n(Najpierw poprosimy Cię o zalogowanie.){{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  customer_document_reviewed: {
    subject: 'Twój dokument nie został zaakceptowany: {{document_title}}',
    body_html: `<h2>Dokument nie został zaakceptowany</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Przesłany przez Ciebie dokument <strong>{{document_title}}</strong> nie został zaakceptowany.</p>
{{#if review_note}}<p><strong>Powód:</strong> {{review_note}}</p>{{/if}}
<p>Możesz przesłać poprawioną wersję w swoim portalu klienta.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{document_link}}" class="button">Otwórz dokument</a></p>
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nPrzesłany przez Ciebie dokument {{document_title}} nie został zaakceptowany.{{#if review_note}}\nPowód: {{review_note}}{{/if}}\n\nMożesz przesłać poprawioną wersję w swoim portalu klienta: {{document_link}}{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  customer_document_shared: {
    subject: 'Czeka na Ciebie nowy dokument: {{document_title}}',
    body_html: `<h2>Nowy dokument</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>W Twoim portalu klienta udostępniono dokument: <strong>{{document_title}}</strong>{{#if event_name}} do „{{event_name}}”{{/if}}.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{document_link}}" class="button">Otwórz dokument</a></p>
<p style="font-size: 13px; color: #666;">Najpierw poprosimy Cię o zalogowanie. Wszystkie Twoje dokumenty są w portalu: {{dashboard_link}}</p>
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nW Twoim portalu klienta udostępniono dokument: {{document_title}}{{#if event_name}} do „{{event_name}}”{{/if}}.\n\nOtwórz: {{document_link}}\n(Najpierw poprosimy Cię o zalogowanie.)\n\nWszystkie Twoje dokumenty: {{dashboard_link}}{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  customer_document_uploaded_admin: {
    subject: '{{customer_name}} przesłał(a) dokument: {{document_title}}',
    body_html: `<h2>Nowy plik od klienta</h2>
<p>{{customer_name}} przesłał(a) <strong>{{document_title}}</strong> w portalu klienta. Dokument pozostaje dla niego niedostępny, dopóki nie zostanie sprawdzony.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{admin_link}}" class="button">Sprawdź w panelu</a></p>`,
    body_text: '{{customer_name}} przesłał(a) {{document_title}} w portalu klienta. Dokument pozostaje dla niego niedostępny, dopóki nie zostanie sprawdzony.\n\nSprawdź: {{admin_link}}',
  },
  customer_gallery_assigned: {
    subject: 'Nowy dostęp do galerii na Twoim koncie',
    body_html: `<h2>Masz dostęp do nowej galerii</h2>
<p>Dzień dobry, {{customer_name}},</p>
{{#if singular}}<p>Twój fotograf właśnie udostępnił Ci nową galerię na Twoim koncie:</p>{{/if}}{{#if multiple}}<p>Twój fotograf właśnie udostępnił Ci nowe galerie na Twoim koncie (liczba: {{gallery_count}}):</p>{{/if}}
{{gallery_list_html}}
<p style="text-align: center; margin: 30px 0;">
  <a href="{{dashboard_link}}" class="button">Otwórz swój panel</a>
</p>
<p style="font-size: 13px; color: #666;">Jeśli przycisk nie działa, skopiuj ten link i wklej go w przeglądarce:<br>
<span style="word-break: break-all;">{{dashboard_link}}</span></p>`,
    body_text: 'Masz dostęp do nowej galerii\n\nDzień dobry, {{customer_name}},\n\nTwój fotograf właśnie udostępnił Ci nowe galerie na Twoim koncie (liczba: {{gallery_count}}):\n\n{{gallery_list_text}}\n\nOtwórz swój panel: {{dashboard_link}}',
  },
  customer_invitation: {
    subject: 'Zaproszenie do Twoich galerii zdjęć',
    body_html: `
<h2>Witamy w Twoich galeriach zdjęć</h2>
<p>Zapraszamy do założenia konta klienta, dzięki któremu zobaczysz wszystkie galerie swoich wydarzeń w jednym miejscu — bez żonglowania osobnymi linkami i hasłami.</p>
<div style="text-align: center; margin: 30px 0;">
  <a href="{{invite_link}}" class="button">Załóż konto</a>
</div>
<p>To zaproszenie wygasa {{expires_at}}. Jeśli link nie działa, skopiuj go i wklej w przeglądarce:</p>
<p style="word-break: break-all; font-size: 13px; color: #666;">{{invite_link}}</p>
<p>Jeśli nie spodziewałeś(-aś) się tej wiadomości, możesz ją po prostu zignorować.</p>`,
    body_text: 'Witamy w Twoich galeriach zdjęć\n\nZapraszamy do założenia konta klienta, dzięki któremu zobaczysz wszystkie galerie swoich wydarzeń w jednym miejscu — bez żonglowania osobnymi linkami i hasłami.\n\nZałóż konto: {{invite_link}}\n\nTo zaproszenie wygasa {{expires_at}}.\n\nJeśli nie spodziewałeś(-aś) się tej wiadomości, możesz ją po prostu zignorować.',
  },
  customer_invitation_reminder: {
    subject: 'Przypomnienie: Twoje konto klienta czeka',
    body_html: `<h2>Twoje konto klienta czeka</h2>
<p>Jakiś czas temu otrzymałeś(-aś) zaproszenie do założenia konta klienta, w którym zobaczysz wszystkie galerie swoich wydarzeń w jednym miejscu. Konto nie zostało jeszcze założone.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{invite_link}}" class="button">Załóż konto</a></p>
<p>To zaproszenie wygasa {{expires_at}}. Użyj linku z tej wiadomości: link z pierwszego zaproszenia już nie działa.</p>
<p style="word-break: break-all; font-size: 13px; color: #666;">{{invite_link}}</p>
<p>Jeśli nie spodziewałeś(-aś) się tej wiadomości, możesz ją po prostu zignorować.</p>
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Jakiś czas temu otrzymałeś(-aś) zaproszenie do założenia konta klienta, w którym zobaczysz wszystkie galerie swoich wydarzeń w jednym miejscu. Konto nie zostało jeszcze założone.\n\nZałóż konto: {{invite_link}}\n\nTo zaproszenie wygasa {{expires_at}}. Użyj linku z tej wiadomości: link z pierwszego zaproszenia już nie działa.\n\nJeśli nie spodziewałeś(-aś) się tej wiadomości, możesz ją po prostu zignorować.{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  customer_password_reset: {
    subject: 'Zresetuj hasło do konta klienta',
    body_html: `<p>Dzień dobry,</p>
<p>Twój fotograf zainicjował zresetowanie hasła do Twojego konta klienta.</p>
<p><a href="{{reset_link}}" class="button">Ustaw nowe hasło</a></p>
<p>Ten link wygasa {{expires_at}}.</p>
<p>Jeśli się tego nie spodziewałeś(-aś), możesz zignorować tę wiadomość — obecne hasło działa, dopóki nie klikniesz linku.</p>`,
    body_text: 'Zresetuj hasło do konta klienta\n\nTwój fotograf zainicjował zresetowanie hasła do Twojego konta klienta.\n\nUstaw nowe hasło: {{reset_link}}\n\nTen link wygasa {{expires_at}}.\n\nJeśli się tego nie spodziewałeś(-aś), możesz zignorować tę wiadomość — obecne hasło działa, dopóki nie klikniesz linku.',
  },
  database_backup_completed: {
    subject: 'Kopia zapasowa bazy danych wykonana pomyślnie',
    body_html: `<h2>Kopia zapasowa bazy danych wykonana</h2>
<p>Zaplanowana kopia zapasowa bazy danych została pomyślnie wykonana.</p>
<p><strong>Podsumowanie:</strong></p>
<ul>
  <li>Typ kopii: {{backup_type}}</li>
  <li>Czas trwania: {{duration}}</li>
  <li>Rozmiar pliku: {{file_size}}</li>
  <li>Stopień kompresji: {{compression_ratio}}</li>
  <li>Ścieżka pliku: {{file_path}}</li>
</ul>`,
    body_text: 'Kopia zapasowa bazy danych wykonana\n\nZaplanowana kopia zapasowa bazy danych została pomyślnie wykonana.\n\nTyp kopii: {{backup_type}}\nCzas trwania: {{duration}}\nRozmiar pliku: {{file_size}}\nStopień kompresji: {{compression_ratio}}\nŚcieżka pliku: {{file_path}}',
  },
  database_backup_failed: {
    subject: 'Kopia zapasowa bazy danych nie powiodła się — alert krytyczny',
    body_html: `<h2>Kopia zapasowa bazy danych nie powiodła się</h2>
<p>Zaplanowana kopia zapasowa bazy danych nie powiodła się i wymaga natychmiastowej uwagi.</p>
<p><strong>Szczegóły błędu:</strong></p>
<ul>
  <li>Typ kopii: {{backup_type}}</li>
  <li>Czas: {{timestamp}}</li>
  <li>Błąd: {{error_message}}</li>
</ul>
<p>To krytyczny problem, który może utrudnić odtworzenie danych po awarii. Zbadaj go natychmiast.</p>`,
    body_text: 'Kopia zapasowa bazy danych nie powiodła się\n\nZaplanowana kopia zapasowa bazy danych nie powiodła się.\n\nTyp kopii: {{backup_type}}\nCzas: {{timestamp}}\nBłąd: {{error_message}}\n\nTo krytyczny problem — zbadaj go natychmiast.',
  },
  delivery_due_reminder: {
    subject: '{{#if overdue}}Po terminie{{/if}}{{#if due_soon}}Termin wkrótce{{/if}}: pełna galeria dla {{event_name}}',
    body_html: `<h2>{{#if overdue}}Pełna galeria po terminie{{/if}}{{#if due_soon}}Termin pełnej galerii się zbliża{{/if}}</h2>
<p>Pełną galerię dla „{{event_name}}” obiecano do <strong>{{due_date}}</strong>.</p>
<p>W galerii jest na razie {{delivered_count}} z ok. {{expected_count}} zdjęć.</p>
<p>Gdy galeria będzie kompletna, oznacz ją jako gotową, aby klient otrzymał powiadomienie.</p>
<p><a href="{{admin_link}}">Otwórz wydarzenie</a></p>`,
    body_text: 'Pełną galerię dla „{{event_name}}” obiecano do {{due_date}}.\n\nW galerii jest na razie {{delivered_count}} z ok. {{expected_count}} zdjęć.\n\nGdy galeria będzie kompletna, oznacz ją jako gotową, aby klient otrzymał powiadomienie.\n\n{{admin_link}}',
  },
  download_ready: {
    subject: 'Twoje pobieranie jest gotowe: {{event_name}}',
    body_html: `<h2>Twoje pobieranie jest gotowe</h2>
<p>Zdjęcia, o które prosiłeś(-aś), z galerii „{{event_name}}” zostały przygotowane.</p>
<p><a href="{{gallery_link}}">Otwórz galerię, aby je pobrać</a></p>
<p>Pobieranie będzie dostępne jeszcze przez około {{available_hours}} godz. Potem możesz po prostu zlecić je ponownie w galerii.</p>`,
    body_text: 'Twoje pobieranie jest gotowe\n\nZdjęcia, o które prosiłeś(-aś), z galerii „{{event_name}}” zostały przygotowane.\n\nOtwórz galerię, aby je pobrać: {{gallery_link}}\n\nPobieranie będzie dostępne jeszcze przez około {{available_hours}} godz. Potem możesz po prostu zlecić je ponownie w galerii.',
  },
  event_reminder_birthday: {
    subject: '{{event_name}}, {{event_date}} — krótkie ustalenia',
    body_html: `<p>Dzień dobry, {{customer_name}},</p>
<p>{{event_name}} już <strong>{{event_date}}</strong> — za około {{days_before}} dni. Kilka krótkich pytań przed tym dniem:</p>
<ul>
  <li><strong>Liczba gości:</strong> ilu mniej więcej gości się spodziewać? To pomoże nam zaplanować zdjęcia grupowe i reportaż.</li>
  <li><strong>Harmonogram:</strong> kiedy będzie tort lub „Sto lat”? Zawsze chcemy być gotowi na ten moment.</li>
  <li><strong>Motyw lub dress code:</strong> jeśli jest, daj nam znać, żebyśmy dopasowali się do klimatu.</li>
  <li><strong>Niespodzianki:</strong> czy są goście lub momenty-niespodzianki, o których mamy milczeć?</li>
</ul>
<p>Cieszymy się na wspólne świętowanie — daj znać, jeśli coś się zmieniło.</p>
<p style="margin-top: 24px;">Do zobaczenia,<br>{{business_name}}</p>`,
    body_text: 'Dzień dobry, {{customer_name}},\n\n{{event_name}} już {{event_date}} — za około {{days_before}} dni. Kilka krótkich pytań:\n- Liczba gości: ilu mniej więcej?\n- Harmonogram: kiedy będzie tort lub „Sto lat”?\n- Motyw lub dress code, jeśli jest.\n- Niespodzianki, o których mamy milczeć?\n\nCieszymy się na wspólne świętowanie — daj znać, jeśli coś się zmieniło.\n\nDo zobaczenia,\n{{business_name}}',
  },
  event_reminder_corporate: {
    subject: 'Przygotowanie do relacji: {{event_name}}, {{event_date}}',
    body_html: `<p>Dzień dobry, {{customer_name}},</p>
<p>{{event_name}} odbędzie się <strong>{{event_date}}</strong> — za około {{days_before}} dni. Aby relacja odpowiadała Państwa celom, prosimy o potwierdzenie kilku kwestii:</p>
<ul>
  <li><strong>Brief zdjęciowy:</strong> do czego posłużą zdjęcia — komunikacja wewnętrzna, materiały prasowe, social media, strona WWW? Wpływa to na kadrowanie.</li>
  <li><strong>Agenda / scenariusz:</strong> kto i kiedy przemawia oraz momenty warte uwagi (nagrody, panele, Q&amp;A).</li>
  <li><strong>VIP-y i marka:</strong> krótka lista osób priorytetowych oraz wytyczne dotyczące logo i kolorów, aby materiał był spójny.</li>
  <li><strong>Dostęp:</strong> wejście, ewentualna rampa rozładunkowa, osoba kontaktowa na miejscu rano. Czy potrzebne są identyfikatory lub akredytacja?</li>
  <li><strong>Poufność:</strong> czy są sesje ściśle wewnętrzne, bez zdjęć?</li>
  <li><strong>Dostarczenie:</strong> jakiego terminu potrzebujecie (wybór dla prasy w 24 h, pełna galeria później)?</li>
</ul>
<p>Chętnie porozmawiamy wcześniej przez 10 minut, jeśli to wygodniejsze niż e-mail.</p>
<p style="margin-top: 24px;">Do zobaczenia,<br>{{business_name}}</p>`,
    body_text: 'Dzień dobry, {{customer_name}},\n\n{{event_name}} odbędzie się {{event_date}} — za około {{days_before}} dni. Aby relacja odpowiadała Państwa celom, prosimy o potwierdzenie kilku kwestii:\n- Brief zdjęciowy: komunikacja wewnętrzna, materiały prasowe, social media, strona WWW?\n- Agenda / scenariusz: prelegenci, nagrody, panele, Q&A.\n- VIP-y i marka: osoby priorytetowe oraz wytyczne dotyczące logo i kolorów.\n- Dostęp: wejście, rampa rozładunkowa, osoba kontaktowa na miejscu. Czy potrzebne są identyfikatory?\n- Poufność: czy są sesje bez zdjęć?\n- Dostarczenie: oczekiwany termin (wybór dla prasy w 24 h, pełna galeria później)?\n\nChętnie porozmawiamy wcześniej przez 10 minut, jeśli to wygodniejsze niż e-mail.\n\nDo zobaczenia,\n{{business_name}}',
  },
  event_reminder_default: {
    subject: 'Przypomnienie: {{event_name}} za {{days_before}} dni',
    body_html: `<p>Dzień dobry, {{customer_name}},</p>
<p>Krótkie przypomnienie: <strong>{{event_name}}</strong> już <strong>{{event_date}}</strong> — za około {{days_before}} dni.</p>
<p>Kilka rzeczy, które pomogą nam sprawnie zacząć w dniu wydarzenia:</p>
<ul>
  <li>Potwierdź dokładną godzinę rozpoczęcia i adres (pinezka z mapy świetnie się sprawdza).</li>
  <li>Daj znać, na co mamy zwrócić uwagę — ważni goście, momenty-niespodzianki, miejsca z ograniczonym dostępem.</li>
  <li>Wydarzenia w środku: mały kącik na sprzęt to ogromna pomoc.</li>
</ul>
<p>Jeśli coś się zmieniło od naszej ostatniej rozmowy, po prostu odpowiedz na tę wiadomość.</p>
<p style="margin-top: 24px;">Do zobaczenia,<br>{{business_name}}</p>`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nKrótkie przypomnienie: {{event_name}} już {{event_date}} — za około {{days_before}} dni.\n\nKilka rzeczy, które pomogą nam sprawnie zacząć w dniu wydarzenia:\n- Potwierdź dokładną godzinę rozpoczęcia i adres.\n- Daj znać, na co mamy zwrócić uwagę (ważni goście, momenty-niespodzianki, miejsca z ograniczonym dostępem).\n- Wydarzenia w środku: mały kącik na sprzęt to ogromna pomoc.\n\nJeśli coś się zmieniło od naszej ostatniej rozmowy, po prostu odpowiedz na tę wiadomość.\n\nDo zobaczenia,\n{{business_name}}',
  },
  event_reminder_other: {
    subject: '{{event_name}}, {{event_date}} — przygotowania',
    body_html: `<p>Dzień dobry, {{customer_name}},</p>
<p>{{event_name}} odbędzie się <strong>{{event_date}}</strong> — za około {{days_before}} dni. Krótka notatka przed wydarzeniem:</p>
<ul>
  <li><strong>Godzina rozpoczęcia i adres:</strong> potwierdź oba — nawet drobne zmiany mają znaczenie dla dojazdu i przygotowania.</li>
  <li><strong>Przebieg dnia:</strong> orientacyjny harmonogram kluczowych momentów (początek, najważniejsze punkty, zakończenie) pomoże nam być we właściwym miejscu.</li>
  <li><strong>Miejsce na sprzęt:</strong> jeśli wydarzenie jest w środku, mały kącik na sprzęt bardzo pomaga.</li>
  <li><strong>Szczególne życzenia:</strong> osoby, na których mamy się skupić, rzeczy do uniknięcia, dress code, niespodzianki — po prostu daj znać.</li>
</ul>
<p>Jeśli coś się zmieniło od naszej ostatniej rozmowy, odpowiedz na tę wiadomość.</p>
<p style="margin-top: 24px;">Do zobaczenia,<br>{{business_name}}</p>`,
    body_text: 'Dzień dobry, {{customer_name}},\n\n{{event_name}} odbędzie się {{event_date}} — za około {{days_before}} dni. Krótka notatka przed wydarzeniem:\n- Godzina rozpoczęcia i adres: potwierdź oba.\n- Przebieg dnia: orientacyjny harmonogram kluczowych momentów.\n- Miejsce na sprzęt: mały kącik, jeśli wydarzenie jest w środku.\n- Szczególne życzenia: osoby, na których mamy się skupić, rzeczy do uniknięcia, dress code, niespodzianki.\n\nJeśli coś się zmieniło, po prostu odpowiedz na tę wiadomość.\n\nDo zobaczenia,\n{{business_name}}',
  },
  event_reminder_wedding: {
    subject: 'Wasz ślub {{event_date}} — ostatnie szczegóły',
    body_html: `<p>Dzień dobry, {{customer_name}},</p>
<p>Wasz dzień ślubu już niedługo — <strong>{{event_date}}</strong>, za około {{days_before}} dni. Bardzo się na niego cieszymy.</p>
<p>Krótka lista kontrolna, aby fotografowanie przebiegło sprawnie:</p>
<ul>
  <li><strong>Harmonogram:</strong> orientacyjny plan dnia godzina po godzinie (przygotowania → ceremonia → sesja portretowa → przyjęcie → zabawa) pomoże nam przewidzieć każdy moment.</li>
  <li><strong>Zdjęcia rodzinne:</strong> krótka lista obowiązkowych zdjęć grupowych (z imionami) sprawi, że pójdą szybko i bez stresu.</li>
  <li><strong>Miejsce przygotowań:</strong> pokój z naturalnym światłem (przy oknie) robi ogromną różnicę.</li>
  <li><strong>Niespodzianki:</strong> dajcie znać o niespodziankach, abyśmy byli we właściwym miejscu we właściwej chwili — i niczego przypadkiem nie zdradzili.</li>
  <li><strong>Logistyka:</strong> godzina ceremonii, adres miejsca, informacje o parkingu i numer telefonu do koordynatora dnia.</li>
</ul>
<p>Jeśli coś się zmieniło od naszej ostatniej rozmowy — nawet drobiazg — po prostu odpowiedzcie na tę wiadomość.</p>
<p style="margin-top: 24px;">Do zobaczenia,<br>{{business_name}}</p>`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nWasz dzień ślubu już niedługo — {{event_date}}, za około {{days_before}} dni. Bardzo się na niego cieszymy.\n\nKrótka lista kontrolna, aby fotografowanie przebiegło sprawnie:\n- Harmonogram: orientacyjny plan dnia godzina po godzinie pomoże nam przewidzieć każdy moment.\n- Zdjęcia rodzinne: krótka lista obowiązkowych zdjęć grupowych (z imionami).\n- Miejsce przygotowań: pokój z naturalnym światłem robi ogromną różnicę.\n- Niespodzianki: dajcie znać, abyśmy byli we właściwym miejscu — i niczego nie zdradzili.\n- Logistyka: godzina ceremonii, adres, parking, kontakt do koordynatora.\n\nJeśli coś się zmieniło od naszej ostatniej rozmowy, po prostu odpowiedzcie na tę wiadomość.\n\nDo zobaczenia,\n{{business_name}}',
  },
  expiration_warning: {
    subject: 'Twoja galeria zdjęć wkrótce wygaśnie',
    body_html: `<h2>Galeria wkrótce wygaśnie</h2>
<p>Dzień dobry, {{host_name}},</p>
<p>Twoja galeria zdjęć „{{event_name}}” wygaśnie za {{days_remaining}} dni.</p>
<p>Po wygaśnięciu galeria zostanie zarchiwizowana i nie będzie już dostępna dla gości.</p>
<p><a href="{{gallery_link}}">Otwórz galerię</a></p>`,
    body_text: 'Galeria wkrótce wygaśnie\n\nDzień dobry, {{host_name}},\n\nTwoja galeria zdjęć „{{event_name}}” wygaśnie za {{days_remaining}} dni.',
  },
  gallery_completed: {
    subject: 'Twoja pełna galeria jest gotowa: {{event_name}}',
    body_html: `<h2>Twoja pełna galeria jest gotowa</h2>
<p>Dzień dobry, {{host_name}},</p>
<p>Wszystkie zdjęcia z „{{event_name}}” są już w Twojej galerii: łącznie {{photo_count}}, razem z otrzymanym wcześniej pierwszym spojrzeniem.</p>
<p><a href="{{gallery_link}}">Otwórz swoją galerię</a></p>
{{#if expiry_date}}<p>Galeria jest dostępna do {{expiry_date}}.</p>{{/if}}`,
    body_text: 'Twoja pełna galeria jest gotowa\n\nDzień dobry, {{host_name}},\n\nWszystkie zdjęcia z „{{event_name}}” są już w Twojej galerii: łącznie {{photo_count}}, razem z otrzymanym wcześniej pierwszym spojrzeniem.\n\nOtwórz swoją galerię: {{gallery_link}}{{#if expiry_date}}\n\nGaleria jest dostępna do {{expiry_date}}.{{/if}}',
  },
  gallery_created: {
    subject: 'Twoja galeria zdjęć jest gotowa!',
    body_html: `<h2>Galeria została utworzona</h2>
<p>Dzień dobry, {{host_name}},</p>
<p>Twoja galeria zdjęć „{{event_name}}” została utworzona!</p>
<p><strong>Szczegóły galerii:</strong></p>
<ul>
  <li>Data wydarzenia: {{event_date}}</li>
  <li>Link do galerii: {{gallery_link}}</li>
  <li>Hasło: {{gallery_password}}</li>
  {{#if expiry_date}}<li>Wygasa: {{expiry_date}}</li>{{/if}}
</ul>
<p>Przekaż ten link i hasło swoim gościom, aby mogli oglądać i pobierać zdjęcia.</p>
{{#if welcome_message}}<p><em>{{welcome_message}}</em></p>{{/if}}`,
    body_text: 'Galeria została utworzona\n\nDzień dobry, {{host_name}},\n\nTwoja galeria zdjęć „{{event_name}}” została utworzona!',
  },
  gallery_expired: {
    subject: 'Twoja galeria zdjęć wygasła',
    body_html: `<h2>Galeria wygasła</h2>
<p>Dzień dobry, {{host_name}},</p>
<p>Twoja galeria zdjęć „{{event_name}}” wygasła {{expiry_date}} i nie jest już dostępna online.</p>
<p>Twoje zdjęcia zostały bezpiecznie zarchiwizowane — nic nie zginęło.</p>
<p><strong>Szczegóły galerii:</strong></p>
<ul>
  <li>Data wydarzenia: {{event_date}}</li>
  <li>Wygasła: {{expiry_date}}</li>
</ul>
{{#if support_email}}<p>Jeśli potrzebujesz dostępu do zarchiwizowanych zdjęć, napisz do nas: <a href="mailto:{{support_email}}">{{support_email}}</a>.</p>{{/if}}`,
    body_text: 'Galeria wygasła\n\nDzień dobry, {{host_name}},\n\nTwoja galeria zdjęć „{{event_name}}” wygasła {{expiry_date}} i nie jest już dostępna online.\n\nTwoje zdjęcia zostały bezpiecznie zarchiwizowane — nic nie zginęło.\n\nData wydarzenia: {{event_date}}\nWygasła: {{expiry_date}}\n\n{{#if support_email}}Jeśli potrzebujesz dostępu do zarchiwizowanych zdjęć, napisz do nas: {{support_email}}.{{/if}}',
  },
  invoice_cancelled: {
    subject: 'Faktura {{invoice_number}} anulowana',
    body_html: '<p>Dzień dobry, {{customer_name}},</p><p>Faktura {{invoice_number}} została anulowana. Prosimy nie brać pod uwagę wcześniejszych przypomnień dotyczących tej faktury.</p>',
    body_text: 'Faktura {{invoice_number}} została anulowana.',
  },
  invoice_collections_handoff: {
    subject: 'Do windykacji: faktura {{invoice_number}} nadal niezapłacona po upomnieniach',
    body_html: `<h2>Gotowe do przekazania do windykacji</h2>
<p>Faktura <strong>{{invoice_number}}</strong>{{#if event_name}} ({{event_name}}){{/if}} jest nadal niezapłacona po {{reminder_level}} przypomnieniach. PDF faktury jest w załączniku do przekazania dalej.</p>
<table role="presentation" cellpadding="6" cellspacing="0" border="0" style="border-collapse: collapse; margin: 16px 0;">
  <tr><td style="color:#666;">Klient</td><td><strong>{{customer_name}}</strong></td></tr>
  {{#if customer_email}}<tr><td style="color:#666;">E-mail</td><td>{{customer_email}}</td></tr>{{/if}}
  {{#if customer_address}}<tr><td style="color:#666;">Adres</td><td>{{customer_address}}</td></tr>{{/if}}
  <tr><td style="color:#666;">Termin płatności</td><td>{{due_date}}</td></tr>
  <tr><td style="color:#666;">Kwota pierwotna</td><td>{{original_amount}}</td></tr>
  {{#if late_fee_amount}}<tr><td style="color:#666;">Opłaty za opóźnienie</td><td>{{late_fee_amount}}</td></tr>{{/if}}
  <tr><td style="color:#666;">Zapłacono</td><td>{{paid_amount}}</td></tr>
  <tr><td style="color:#666;"><strong>Do zapłaty</strong></td><td><strong>{{outstanding_amount}}</strong></td></tr>
</table>
<p style="font-size:13px;color:#666;">Przekaż firmie windykacyjnej lub do postępowania egzekucyjnego. Automatyczne powiadomienie.</p>`,
    body_text: 'Gotowe do przekazania do windykacji\n\nFaktura {{invoice_number}}{{#if event_name}} ({{event_name}}){{/if}} jest nadal niezapłacona po {{reminder_level}} przypomnieniach. PDF faktury jest w załączniku.\n\n  Klient:            {{customer_name}}{{#if customer_email}}\n  E-mail:            {{customer_email}}{{/if}}{{#if customer_address}}\n  Adres:             {{customer_address}}{{/if}}\n  Termin płatności:  {{due_date}}\n  Kwota pierwotna:   {{original_amount}}{{#if late_fee_amount}}\n  Opłaty za opóźn.:  {{late_fee_amount}}{{/if}}\n  Zapłacono:         {{paid_amount}}\n  Do zapłaty:        {{outstanding_amount}}\n\nPrzekaż firmie windykacyjnej lub do postępowania egzekucyjnego.',
  },
  invoice_paid_admin_notification: {
    subject: 'Otrzymano płatność: faktura {{invoice_number}}',
    body_html: `<h2>Płatność zapisana</h2>
<p>Faktura <strong>{{invoice_number}}</strong> dla <strong>{{customer_name}}</strong>{{#if event_name}} ({{event_name}}){{/if}} została oznaczona jako zapłacona w całości.</p>
<table role="presentation" cellpadding="6" cellspacing="0" border="0" style="border-collapse: collapse; margin: 16px 0;">
  <tr><td style="color: #666;">Kwota faktury</td><td><strong>{{total_amount}}</strong></td></tr>
  <tr><td style="color: #666;">Zapłacono łącznie</td><td><strong>{{paid_amount}}</strong></td></tr>
  {{#if skonto_applied}}<tr><td style="color: #0d9488;">Zapłacono ze skontem ({{skonto_percent}}%)</td><td style="color: #0d9488;"><strong>−{{skonto_discount_amount}}</strong></td></tr>{{/if}}
  {{#if payment_method}}<tr><td style="color: #666;">Metoda płatności</td><td>{{payment_method}}</td></tr>{{/if}}
  {{#if payment_reference}}<tr><td style="color: #666;">Tytuł / referencja</td><td>{{payment_reference}}</td></tr>{{/if}}
  <tr><td style="color: #666;">Zapisano</td><td>{{paid_at}}</td></tr>
</table>
<p style="font-size: 13px; color: #666;">To automatyczne powiadomienie — nie musisz nic robić.</p>`,
    body_text: 'Płatność zapisana\n\nFaktura {{invoice_number}} dla {{customer_name}}{{#if event_name}} ({{event_name}}){{/if}} została oznaczona jako zapłacona w całości.\n\n  Kwota faktury:           {{total_amount}}\n  Zapłacono łącznie:       {{paid_amount}}{{#if skonto_applied}}\n  Zapłacono ze skontem ({{skonto_percent}}%): -{{skonto_discount_amount}}{{/if}}{{#if payment_method}}\n  Metoda płatności:        {{payment_method}}{{/if}}{{#if payment_reference}}\n  Tytuł / referencja:      {{payment_reference}}{{/if}}\n  Zapisano:                {{paid_at}}\n\nTo automatyczne powiadomienie — nie musisz nic robić.',
  },
  invoice_paid_receipt: {
    subject: 'Potwierdzenie zapłaty faktury {{invoice_number}}',
    body_html: `<h2>Płatność otrzymana</h2><p>Dzień dobry, {{customer_name}},</p>
<p>{{paid_at}} otrzymaliśmy Twoją płatność w wysokości <strong>{{paid_amount}}</strong> za fakturę {{invoice_number}}. Dziękujemy!</p>`,
    body_text: 'Potwierdzenie: {{paid_at}} otrzymaliśmy {{paid_amount}} za fakturę {{invoice_number}}.',
  },
  invoice_payment_check: {
    subject: 'Sprawdź płatność za fakturę {{invoice_number}}',
    body_html: `<h2>Czas sprawdzić płatność</h2>
<p>Termin płatności faktury <strong>{{invoice_number}}</strong> dla <strong>{{customer_name}}</strong>{{#if event_name}} ({{event_name}}){{/if}} minął <strong>{{due_date}}</strong>. Kwota: <strong>{{total_amount}}</strong>.</p>
<p>Sprawdź w banku, co (i czy w ogóle) wpłynęło, a następnie kliknij odpowiedni przycisk poniżej — logowanie nie jest potrzebne.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 24px auto; border-collapse: collapse;">
  <tr>
    <td style="padding: 0 6px;">
      <a href="{{paid_url}}" style="background: #16a34a; color: #fff; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-weight: 600; display: inline-block;">Zapłacono w całości</a>
    </td>
    {{#if has_skonto}}<td style="padding: 0 6px;">
      <a href="{{skonto_url}}" style="background: #0d9488; color: #fff; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-weight: 600; display: inline-block;">Zapłacono ze skontem ({{skonto_amount}})</a>
    </td>{{/if}}
    <td style="padding: 0 6px;">
      <a href="{{partial_url}}" style="background: #2563eb; color: #fff; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-weight: 600; display: inline-block;">Zapłacono częściowo</a>
    </td>
    <td style="padding: 0 6px;">
      <a href="{{unpaid_url}}" style="background: #dc2626; color: #fff; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-weight: 600; display: inline-block;">Jeszcze nie zapłacono</a>
    </td>
  </tr>
</table>
<p style="font-size: 13px; color: #666;">Jeśli wybierzesz „Jeszcze nie zapłacono” lub „Zapłacono częściowo”, system zaplanuje kolejne przypomnienie dla klienta{{#if late_fee_due}} z opłatą za opóźnienie w wysokości {{late_fee_amount}}{{/if}}.</p>`,
    body_text: 'Czas sprawdzić płatność\n\nTermin płatności faktury {{invoice_number}} dla {{customer_name}}{{#if event_name}} ({{event_name}}){{/if}} minął {{due_date}}. Kwota: {{total_amount}}.\n\nPotwierdź, co wpłynęło:\n  Zapłacono w całości:    {{paid_url}}{{#if has_skonto}}\n  Zapłacono ze skontem ({{skonto_amount}}): {{skonto_url}}{{/if}}\n  Częściowo:              {{partial_url}}\n  Jeszcze nie zapłacono:  {{unpaid_url}}\n\nWybranie „Jeszcze nie zapłacono” lub „Zapłacono częściowo” zaplanuje przypomnienie dla klienta{{#if late_fee_due}} z opłatą za opóźnienie w wysokości {{late_fee_amount}}{{/if}}.',
  },
  invoice_payment_check_action_recorded: {
    subject: 'Zapisano akcję sprawdzenia płatności: faktura {{invoice_number}}',
    body_html: `<h2>Użyto linku do sprawdzenia płatności</h2>
<p>Ktoś użył linku do sprawdzenia płatności (bez logowania) dla faktury <strong>{{invoice_number}}</strong>{{#if customer_name}} ({{customer_name}}){{/if}}{{#if event_name}}, {{event_name}}{{/if}} i zapisał: <strong>{{action}}</strong>{{#if has_amount}} ({{amount}}){{/if}}.</p>
<table role="presentation" cellpadding="6" cellspacing="0" border="0" style="border-collapse: collapse; margin: 16px 0;">
  <tr><td style="color: #666;">Akcja</td><td><strong>{{action}}</strong></td></tr>
  {{#if has_amount}}<tr><td style="color: #666;">Kwota</td><td>{{amount}}</td></tr>{{/if}}
  <tr><td style="color: #666;">Adres IP</td><td>{{ip}}</td></tr>
  <tr><td style="color: #666;">Zapisano</td><td>{{recorded_at}}</td></tr>
</table>
<p style="font-size: 13px; color: #666;">Ten link nie wymaga logowania — tylko tokenu w adresie URL. Jeśli nie rozpoznajesz tej akcji, sprawdź fakturę w panelu administracyjnym.</p>`,
    body_text: 'Użyto linku do sprawdzenia płatności\n\nFaktura {{invoice_number}}{{#if customer_name}} ({{customer_name}}){{/if}}{{#if event_name}}, {{event_name}}{{/if}} — zapisano: {{action}}{{#if has_amount}} ({{amount}}){{/if}}.\n\n  Adres IP:   {{ip}}\n  Zapisano:   {{recorded_at}}\n\nTen link nie wymaga logowania — tylko tokenu w adresie URL. Jeśli nie rozpoznajesz tej akcji, sprawdź fakturę w panelu administracyjnym.',
  },
  invoice_reminder_first: {
    subject: 'Przypomnienie: faktura {{invoice_number}} jest po terminie',
    body_html: `<h2>Przypomnienie o płatności</h2><p>Dzień dobry, {{customer_name}},</p>
<p>Według naszych danych faktura <strong>{{invoice_number}}</strong> (z terminem płatności {{due_date}}) jest przeterminowana o {{days_overdue}} dni. Kwota do zapłaty wynosi <strong>{{total_amount}}</strong>.</p>
<p>Jeśli płatność została już zrealizowana, prosimy zignorować to przypomnienie. W przeciwnym razie w załączniku przesyłamy aktualną kopię.</p>`,
    body_text: 'Faktura {{invoice_number}} jest przeterminowana o {{days_overdue}} dni. Do zapłaty: {{total_amount}}.',
  },
  invoice_reminder_second: {
    subject: 'Drugie przypomnienie: faktura {{invoice_number}}',
    body_html: `<h2>Drugie przypomnienie o płatności</h2><p>Dzień dobry, {{customer_name}},</p>
<p>Faktura <strong>{{invoice_number}}</strong> jest przeterminowana o {{days_overdue}} dni. Zgodnie z warunkami płatności doliczono opłatę za opóźnienie w wysokości <strong>{{late_fee_amount}}</strong>. Nowa kwota łączna wynosi <strong>{{new_total_amount}}</strong>.</p>
<p>Prosimy o jak najszybsze uregulowanie należności. Skorygowana faktura jest w załączniku.</p>`,
    body_text: 'Drugie przypomnienie dotyczące faktury {{invoice_number}}. Doliczono opłatę za opóźnienie: {{late_fee_amount}}. Nowa kwota łączna: {{new_total_amount}}.',
  },
  invoice_sent: {
    subject: 'Faktura {{invoice_number}} — {{total_amount}}',
    body_html: `<h2>Faktura {{invoice_number}}</h2><p>Dzień dobry, {{customer_name}},</p>
<p>W załączniku przesyłamy fakturę {{invoice_number}}{{#if event_name}} za „{{event_name}}”{{/if}}.</p>
<p><strong>Kwota:</strong> {{total_amount}}<br><strong>Termin płatności:</strong> {{due_date}}{{#if installment_label}}<br><strong>Rata:</strong> {{installment_label}} ({{installment_index}}/{{installment_total}}){{/if}}</p>
<p>Dane do płatności znajdziesz w załączonym pliku PDF.</p>`,
    body_text: 'Faktura {{invoice_number}}: {{total_amount}}, termin płatności {{due_date}}.',
  },
  photo_purchase_access: {
    subject: 'Twoje zdjęcia są gotowe do pobrania',
    body_html: `<h2>Twoje zdjęcia są gotowe do pobrania</h2>
<p>Dziękujemy za zakup!</p>
<p>Zdjęcia kupione w galerii <strong>{{gallery_name}}</strong> są gotowe. Możesz je pobrać w pełnej jakości — bez znaku wodnego — na swojej osobistej stronie dostępu:</p>
<p style="text-align: center; margin: 30px 0;">
  <a href="{{access_link}}" class="button">Pobierz moje zdjęcia</a>
</p>
<p style="font-size: 13px; color: #666;">Jeśli przycisk nie działa, skopiuj ten link i wklej go w przeglądarce:<br>
<span style="word-break: break-all;">{{access_link}}</span></p>
<ul>
  <li>Zdjęcia: {{photo_count}}</li>
  <li>Data zakupu: {{purchased_at}}</li>
  <li>Dostęp wygasa: {{expires_at}}</li>
</ul>
<p style="font-size: 13px; color: #666;">Do czasu wygaśnięcia dostępu możesz pobierać zdjęcia dowolną liczbę razy.</p>
{{#if support_email}}<p>Masz pytania? Napisz do nas: <a href="mailto:{{support_email}}">{{support_email}}</a>.</p>{{/if}}`,
    body_text: 'Twoje zdjęcia są gotowe do pobrania\n\nDziękujemy za zakup!\n\nZdjęcia kupione w galerii {{gallery_name}} są gotowe. Pobierz je w pełnej jakości — bez znaku wodnego — na swojej osobistej stronie dostępu:\n\n{{access_link}}\n\nZdjęcia: {{photo_count}}\nData zakupu: {{purchased_at}}\nDostęp wygasa: {{expires_at}}\n\nDo czasu wygaśnięcia dostępu możesz pobierać zdjęcia dowolną liczbę razy.\n\n{{#if support_email}}Masz pytania? Napisz do nas: {{support_email}}.{{/if}}',
  },
  photo_purchase_paused: {
    subject: 'Zakup potwierdzony — pobieranie chwilowo niedostępne',
    body_html: `<h2>Zakup zakończył się powodzeniem</h2>
<p>Dziękujemy za zakup zdjęć (liczba: {{photo_count}}) z galerii <strong>{{gallery_name}}</strong>.</p>
<p>Ta galeria jest chwilowo niedostępna. Twój zakup pozostaje ważny. Użyj tego samego linku, gdy galeria znów będzie dostępna:</p>
<p><a href="{{access_link}}" class="button">Zobacz mój zakup</a></p>
<p>{{access_link}}</p>
<p>Czas utracony podczas przerwy zostanie doliczony do okresu pobierania, gdy galeria wróci.</p>
{{#if expiry_date}}<p>Ostatecznym terminem pozostaje data wygaśnięcia galerii: {{expiry_date}}.</p>{{/if}}
{{#if support_email}}<p>Więcej informacji: <a href="mailto:{{support_email}}">{{support_email}}</a>.</p>{{/if}}`,
    body_text: 'Zakup zakończył się powodzeniem\n\nDziękujemy za zakup zdjęć (liczba: {{photo_count}}) z galerii {{gallery_name}}.\n\nTa galeria jest chwilowo niedostępna. Twój zakup pozostaje ważny. Użyj tego samego linku, gdy galeria znów będzie dostępna:\n{{access_link}}\n\nCzas utracony podczas przerwy zostanie doliczony do okresu pobierania, gdy galeria wróci.\n\n{{#if expiry_date}}Ostatecznym terminem pozostaje data wygaśnięcia galerii: {{expiry_date}}.{{/if}}\n\n{{#if support_email}}Więcej informacji: {{support_email}}.{{/if}}',
  },
  project_brief_updated: {
    subject: 'Szczegóły Twojej rezerwacji zostały zaktualizowane{{#if brief_title}}: {{brief_title}}{{/if}}',
    body_html: `<h2>Szczegóły Twojej rezerwacji zostały zaktualizowane</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Zaktualizowaliśmy uzgodnione szczegóły{{#if brief_title}} dotyczące <strong>{{brief_title}}</strong>{{/if}}. Oto, co się zmieniło:</p>
{{brief_changes_html}}
{{#if portal_link}}<p style="text-align: center; margin: 30px 0;"><a href="{{portal_link}}" class="button">Zobacz wszystkie szczegóły</a></p>{{/if}}
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nZaktualizowaliśmy uzgodnione szczegóły{{#if brief_title}} dotyczące {{brief_title}}{{/if}}. Oto, co się zmieniło:\n\n{{brief_changes_text}}{{#if portal_link}}\n\nWszystkie szczegóły: {{portal_link}}{{/if}}{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
  quote_accepted_admin: {
    subject: 'Oferta {{quote_number}} zaakceptowana przez {{customer_email}}',
    body_html: `<h2>Oferta zaakceptowana</h2><p>{{customer_email}} właśnie zaakceptował(a) ofertę <strong>{{quote_number}}</strong>{{#if event_name}} dla „{{event_name}}”{{/if}}. Razem: {{total_amount}}.</p>
{{#if booked_add_ons}}<p>Zarezerwowane dodatki: {{booked_add_ons}}</p>{{/if}}
{{#if customer_message}}<p><strong>Wiadomość od klienta:</strong><br>{{customer_message}}</p>{{/if}}
<p style="text-align: center; margin: 30px 0;"><a href="{{admin_dashboard_url}}" class="button">Otwórz w panelu</a></p>`,
    body_text: 'Oferta {{quote_number}} zaakceptowana przez {{customer_email}}.{{#if booked_add_ons}} Zarezerwowane dodatki: {{booked_add_ons}}.{{/if}}{{#if customer_message}} Wiadomość: {{customer_message}}{{/if}} Otwórz: {{admin_dashboard_url}}',
  },
  quote_accepted_customer: {
    subject: 'Oferta {{quote_number}} zaakceptowana — dziękujemy',
    body_html: `<h2>Dziękujemy</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>Potwierdzamy, że oferta <strong>{{quote_number}}</strong>{{#if event_name}} dla „{{event_name}}”{{/if}} została zaakceptowana. Razem: <strong>{{total_amount}}</strong>.</p>
{{#if accepted_on_behalf}}<p style="font-size: 13px; color: #666;">Akceptację zapisał w Twoim imieniu fotograf.</p>{{/if}}
<p>Wkrótce odezwiemy się w sprawie kolejnych kroków.</p>`,
    body_text: 'Dzień dobry, {{customer_name}},\n\nPotwierdzamy, że oferta {{quote_number}}{{#if event_name}} dla „{{event_name}}”{{/if}} została zaakceptowana. Razem: {{total_amount}}.\n{{#if accepted_on_behalf}}\nAkceptację zapisał w Twoim imieniu fotograf.\n{{/if}}\nWkrótce odezwiemy się w sprawie kolejnych kroków.',
  },
  quote_addons_updated: {
    subject: 'Twoja zaktualizowana oferta {{quote_number}}',
    body_html: `<h2>Oferta {{quote_number}} zaktualizowana</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>wybór dodatków w zaakceptowanej ofercie {{quote_number}}{{#if event_name}} dla „{{event_name}}”{{/if}} został zaktualizowany.</p>
{{#if booked_list}}<p>Teraz zarezerwowane: {{booked_list}}</p>{{/if}}
{{#if removed_list}}<p>Już niezarezerwowane: {{removed_list}}</p>{{/if}}
<p>Nowa kwota łączna: <strong>{{total_amount}}</strong>.{{#if has_pdf}} Zaktualizowana oferta jest w załączniku.{{/if}}</p>
{{#if response_url}}<p style="text-align: center; margin: 24px 0;"><a href="{{response_url}}" class="button">Otwórz zaktualizowaną ofertę</a></p>
<p>Lub otwórz ją w przeglądarce:<br><span style="word-break: break-all; font-size: 13px;">{{response_url}}</span></p>{{/if}}`,
    body_text: 'Oferta {{quote_number}} zaktualizowana\n\nDzień dobry, {{customer_name}},\n\nwybór dodatków w zaakceptowanej ofercie {{quote_number}} został zaktualizowany.\n{{#if booked_list}}Teraz zarezerwowane: {{booked_list}}\n{{/if}}{{#if removed_list}}Już niezarezerwowane: {{removed_list}}\n{{/if}}\nNowa kwota łączna: {{total_amount}}.{{#if has_pdf}} Zaktualizowana oferta jest w załączniku.{{/if}}{{#if response_url}}\n\nOtwórz zaktualizowaną ofertę: {{response_url}}{{/if}}',
  },
  quote_declined_admin: {
    subject: 'Oferta {{quote_number}} odrzucona przez {{customer_email}}',
    body_html: `<p>{{customer_email}} odrzucił(a) ofertę <strong>{{quote_number}}</strong>{{#if event_name}} dla „{{event_name}}”{{/if}}.</p>
<p><a href="{{admin_dashboard_url}}">Otwórz ofertę w panelu</a></p>`,
    body_text: 'Oferta {{quote_number}} odrzucona przez {{customer_email}}. Otwórz: {{admin_dashboard_url}}',
  },
  quote_sent: {
    subject: 'Twoja oferta {{quote_number}} jest gotowa',
    body_html: `<h2>Oferta {{quote_number}}</h2>
<p>Dzień dobry, {{customer_name}},</p>
<p>W załączniku przesyłamy ofertę {{quote_number}}{{#if event_name}} dla „{{event_name}}”{{/if}}. Kwota łączna: <strong>{{total_amount}}</strong>.</p>
{{#if has_add_ons}}<p>Ta oferta zawiera opcjonalne dodatki. Wybierz je online, zanim ją zaakceptujesz.</p>{{/if}}
<p>Możesz zaakceptować lub odrzucić ofertę bezpośrednio za pomocą przycisków poniżej:</p>
<p style="text-align: center; margin: 30px 0;">
  <a href="{{accept_url}}" class="button">Akceptuję ofertę</a>
  &nbsp;
  <a href="{{decline_url}}" style="display:inline-block;padding:10px 20px;color:#666;text-decoration:underline;">Odrzucam</a>
</p>
<p>Możesz też otworzyć pełną ofertę w przeglądarce:<br>
<span style="word-break: break-all; font-size: 13px;">{{response_url}}</span></p>
{{#if valid_until}}<p style="font-size: 13px; color: #666;">Oferta jest ważna do {{valid_until}}.</p>{{/if}}`,
    body_text: 'Oferta {{quote_number}}\n\nDzień dobry, {{customer_name}},\n\nW załączniku przesyłamy ofertę {{quote_number}}. Razem: {{total_amount}}.\n\n{{#if has_add_ons}}Ta oferta zawiera opcjonalne dodatki. Wybierz je online, zanim ją zaakceptujesz.\n\n{{/if}}Odpowiedz: {{response_url}}\nAkceptuję: {{accept_url}}\nOdrzucam: {{decline_url}}\n\n{{#if valid_until}}Ważna do {{valid_until}}.{{/if}}',
  },
  restore_completed: {
    subject: '✅ Przywracanie zakończone pomyślnie',
    body_html: `<h2>Przywracanie zakończone</h2>
<p>Operacja przywracania zakończyła się pomyślnie.</p>

<h3>Szczegóły:</h3>
<ul>
  <li><strong>Typ przywracania:</strong> {{restore_type}}</li>
  <li><strong>Czas trwania:</strong> {{duration}}</li>
  <li><strong>Przywrócone pliki:</strong> {{files_restored}}</li>
  <li><strong>ID kopii zapasowej:</strong> {{backup_id}}</li>
  <li><strong>Czas:</strong> {{timestamp}}</li>
</ul>

<p>Sprawdź, czy po przywróceniu wszystkie systemy działają prawidłowo.</p>`,
    body_text: 'Przywracanie zakończone\n\nOperacja przywracania zakończyła się pomyślnie.\n\nSzczegóły:\n- Typ przywracania: {{restore_type}}\n- Czas trwania: {{duration}}\n- Przywrócone pliki: {{files_restored}}\n- ID kopii zapasowej: {{backup_id}}\n- Czas: {{timestamp}}\n\nSprawdź, czy po przywróceniu wszystkie systemy działają prawidłowo.',
  },
  restore_failed: {
    subject: '❌ Przywracanie nie powiodło się',
    body_html: `<h2>Przywracanie nie powiodło się</h2>
<p>Operacja przywracania nie powiodła się i wymaga uwagi.</p>

<h3>Szczegóły:</h3>
<ul>
  <li><strong>Typ przywracania:</strong> {{restore_type}}</li>
  <li><strong>Błąd:</strong> {{error_message}}</li>
  <li><strong>Czas:</strong> {{timestamp}}</li>
</ul>

<p>Sprawdź logi systemowe, aby poznać szczegóły, i podejmij odpowiednie działania.</p>

<p><strong>Ważne:</strong> jeśli przed przywracaniem utworzono kopię zapasową, można jej użyć do odzyskania danych.</p>`,
    body_text: 'Przywracanie nie powiodło się\n\nOperacja przywracania nie powiodła się i wymaga uwagi.\n\nSzczegóły:\n- Typ przywracania: {{restore_type}}\n- Błąd: {{error_message}}\n- Czas: {{timestamp}}\n\nSprawdź logi systemowe, aby poznać szczegóły, i podejmij odpowiednie działania.\n\nWażne: jeśli przed przywracaniem utworzono kopię zapasową, można jej użyć do odzyskania danych.',
  },
  goal_reminder: {
    subject: 'Twój cel na miesiąc {{month_name}}: ile jeszcze brakuje',
    body_html: `<h2>Twój cel: {{month_name}} {{year}}</h2>
{{#if missing_revenue}}<p>Brakuje jeszcze <strong>{{missing_revenue}}</strong> przychodu w tym miesiącu, aby utrzymać tempo celu rocznego.</p>{{/if}}
{{#if missing_profit}}<p>Brakuje jeszcze <strong>{{missing_profit}}</strong> zysku w tym miesiącu, aby utrzymać tempo celu rocznego.</p>{{/if}}
<p style="font-size: 13px; color: #666;">Na podstawie dotychczas wystawionych faktur, sprzedaży kartą i zapisanych kosztów. Kwoty w innych walutach nie są uwzględnione.</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{statistics_link}}" class="button">Otwórz statystyki</a></p>`,
    body_text: 'Twój cel: {{month_name}} {{year}}{{#if missing_revenue}}\n\nBrakuje jeszcze {{missing_revenue}} przychodu w tym miesiącu, aby utrzymać tempo celu rocznego.{{/if}}{{#if missing_profit}}\n\nBrakuje jeszcze {{missing_profit}} zysku w tym miesiącu, aby utrzymać tempo celu rocznego.{{/if}}\n\nNa podstawie dotychczas wystawionych faktur, sprzedaży kartą i zapisanych kosztów. Kwoty w innych walutach nie są uwzględnione.\n\nOtwórz statystyki: {{statistics_link}}',
  },
  marks_changed: {
    subject: 'Zmienione oznaczenia: {{event_name}} ({{#if guest_name}}{{guest_name}}, {{/if}}{{current_count}} zdjęć)',
    body_html: `<h2>Zmienione oznaczenia</h2>
<p>Galeria: „{{event_name}}”</p>
{{#if guest_name}}<p>Gość: {{guest_name}}</p>{{/if}}
{{#if newly_marked_list}}<p><strong>Nowo oznaczone (+{{added_count}}):</strong></p><pre style="margin:4px 0 12px;white-space:pre-wrap;font-family:monospace;">{{newly_marked_list}}</pre>{{/if}}
{{#if unmarked_list}}<p><strong>Odznaczone (-{{removed_count}}):</strong></p><pre style="margin:4px 0 12px;white-space:pre-wrap;font-family:monospace;">{{unmarked_list}}</pre>{{/if}}
{{#if currently_marked_list}}<p><strong>Aktualnie oznaczone ({{current_count}}):</strong></p><pre style="margin:4px 0 12px;white-space:pre-wrap;font-family:monospace;">{{currently_marked_list}}</pre>{{/if}}
{{#if lightroom_search}}<p>Wyszukiwanie w Lightroom: <code>{{lightroom_search}}</code></p>{{/if}}
<p><a href="{{admin_link}}">Otwórz galerię</a></p>`,
    body_text: 'Zmienione oznaczenia\n\nGaleria: „{{event_name}}”{{#if guest_name}}\nGość: {{guest_name}}{{/if}}{{#if newly_marked_list}}\n\nNowo oznaczone (+{{added_count}}):\n{{newly_marked_list}}{{/if}}{{#if unmarked_list}}\n\nOdznaczone (-{{removed_count}}):\n{{unmarked_list}}{{/if}}{{#if currently_marked_list}}\n\nAktualnie oznaczone ({{current_count}}):\n{{currently_marked_list}}{{/if}}{{#if lightroom_search}}\n\nWyszukiwanie w Lightroom: {{lightroom_search}}{{/if}}\n\n{{admin_link}}',
  },
  selection_submitted: {
    subject: '{{#if is_selection}}Wybór zakończony{{/if}}{{#if is_approval}}Obrobione zdjęcia zatwierdzone{{/if}}: {{event_name}}',
    body_html: `<h2>{{#if is_selection}}Wybór zakończony{{/if}}{{#if is_approval}}Obrobione zdjęcia zatwierdzone{{/if}}</h2>
<p>Galeria: „{{event_name}}”</p>
{{#if guest_name}}<p>Gość: {{guest_name}}</p>{{/if}}
{{#if is_selection}}<p>Wybrane zdjęcia: <strong>{{item_count}}</strong></p>
<p>Wybory tego gościa są zablokowane, dopóki ponownie nie otworzysz wyboru.</p>{{/if}}
{{#if is_approval}}<p>Zatwierdzone zdjęcia: <strong>{{item_count}}</strong></p>{{/if}}
{{#if rejected_count}}<p>Odrzucone zdjęcia: {{rejected_count}}</p>{{/if}}
{{#if is_approval}}<p>Decyzje tego gościa są zablokowane, dopóki ponownie nie otworzysz akceptacji.</p>{{/if}}
{{#if filenames_list}}<p><strong>Pliki:</strong></p><pre style="margin:4px 0 12px;white-space:pre-wrap;font-family:monospace;">{{filenames_list}}</pre>{{/if}}
{{#if lightroom_search}}<p>Wyszukiwanie w Lightroom: <code>{{lightroom_search}}</code></p>{{/if}}
{{#if note}}<p>Uwagi: {{note}}</p>{{/if}}
<p><a href="{{admin_link}}">Otwórz galerię</a></p>`,
    body_text: '{{#if is_selection}}Wybór zakończony{{/if}}{{#if is_approval}}Obrobione zdjęcia zatwierdzone{{/if}}\n\nGaleria: „{{event_name}}”{{#if guest_name}}\nGość: {{guest_name}}{{/if}}{{#if is_selection}}\nWybrane zdjęcia: {{item_count}}\n\nWybory tego gościa są zablokowane, dopóki ponownie nie otworzysz wyboru.{{/if}}{{#if is_approval}}\nZatwierdzone zdjęcia: {{item_count}}{{/if}}{{#if rejected_count}}\nOdrzucone zdjęcia: {{rejected_count}}{{/if}}{{#if is_approval}}\n\nDecyzje tego gościa są zablokowane, dopóki ponownie nie otworzysz akceptacji.{{/if}}{{#if filenames_list}}\n\nPliki:\n{{filenames_list}}{{/if}}{{#if lightroom_search}}\n\nWyszukiwanie w Lightroom: {{lightroom_search}}{{/if}}{{#if note}}\n\nUwagi: {{note}}{{/if}}\n\n{{admin_link}}',
  },
  storno_issued: {
    subject: 'Faktura korygująca {{storno_number}} do faktury {{original_invoice_number}}',
    body_html: `<p>Dzień dobry, {{customer_name}},</p>
<p>W załączniku przesyłamy fakturę korygującą <strong>{{storno_number}}</strong>, która formalnie anuluje fakturę <strong>{{original_invoice_number}}</strong> z dnia {{original_issue_date}} na kwotę {{total_amount}}.</p>
<p>Pierwotna faktura nie podlega już zapłacie. Zachowaj załączony PDF w swojej dokumentacji i nie bierz pod uwagę wcześniejszych przypomnień.</p>`,
    body_text: 'Faktura korygująca {{storno_number}} formalnie anuluje fakturę {{original_invoice_number}} z dnia {{original_issue_date}} na kwotę {{total_amount}}. Pierwotna faktura nie podlega już zapłacie. PDF w załączniku.',
  },
  transfer_files_received: {
    subject: 'Otrzymano pliki — {{transfer_title}}',
    body_html: `
<h2>Otrzymano pliki</h2>

<p>Do <strong>{{transfer_title}}</strong> przesłano pliki (liczba: {{file_count}}).</p>

<p><strong>Otrzymano:</strong> {{received_at}}<br>
<strong>Dotychczasowa liczba plików w tej prośbie:</strong> {{total_count}}</p>

<p style="margin: 24px 0;">
  <a href="{{admin_url}}" class="button">Otwórz w PicPeak</a>
</p>

<p style="color: #888; font-size: 13px;">Przesłane pliki są przechowywane bez zmian i PicPeak nigdy ich nie otwiera ani nie przetwarza. Przeskanuj je, zanim z nich skorzystasz.</p>

<p>Pozdrawiamy,<br>
Twoja instalacja PicPeak</p>`,
    body_text: 'Otrzymano pliki\n\nDo {{transfer_title}} przesłano pliki (liczba: {{file_count}}).\n\nOtrzymano: {{received_at}}\nDotychczasowa liczba plików w tej prośbie: {{total_count}}\n\nOtwórz w PicPeak: {{admin_url}}\n\nPrzesłane pliki są przechowywane bez zmian i PicPeak nigdy ich nie otwiera ani nie przetwarza. Przeskanuj je, zanim z nich skorzystasz.\n\nPozdrawiamy,\nTwoja instalacja PicPeak',
  },
  transfer_link_expired: {
    subject: 'Link do przesyłki wygasł — {{transfer_title}}',
    body_html: `
<h2>Link do przesyłki wygasł</h2>

<p>Odbiorca nie może już pobrać tej przesyłki plików:</p>

<div style="background-color: #f0f8ff; border-left: 4px solid #5C8762; padding: 20px; margin: 20px 0; border-radius: 4px;">
  <p style="margin: 0;"><strong>Przesyłka:</strong> {{transfer_title}}</p>
  <p style="margin: 10px 0 0 0;"><strong>Wygasła:</strong> {{expiry_date}}</p>
  <p style="margin: 10px 0 0 0;"><strong>Liczba plików:</strong> {{file_count}}</p>
  <p style="margin: 10px 0 0 0;"><strong>Pliki przesłane przez klienta:</strong> {{upload_count}}</p>
</div>

<p>Pliki będą przechowywane jeszcze przez {{grace_days}} dni (do {{delete_date}}),
abyś mógł(-a) ponownie je udostępnić lub zabrać to, czego jeszcze potrzebujesz,
a następnie zostaną automatycznie usunięte.</p>

<p><a href="{{admin_url}}">Otwórz PicTransfer w panelu administracyjnym</a></p>

<p>Pozdrawiamy,<br>
Twoja instalacja PicPeak</p>`,
    body_text: 'Link do przesyłki wygasł\n\nOdbiorca nie może już pobrać tej przesyłki plików:\n\nPrzesyłka: {{transfer_title}}\nWygasła: {{expiry_date}}\nLiczba plików: {{file_count}}\nPliki przesłane przez klienta: {{upload_count}}\n\nPliki będą przechowywane jeszcze przez {{grace_days}} dni (do {{delete_date}}),\nabyś mógł(-a) ponownie je udostępnić lub zabrać to, czego jeszcze potrzebujesz,\na następnie zostaną automatycznie usunięte.\n\nOtwórz PicTransfer w panelu administracyjnym: {{admin_url}}\n\nPozdrawiamy,\nTwoja instalacja PicPeak',
  },
  transfer_ready: {
    subject: '{{transfer_title}} — Twoje pliki są gotowe do pobrania',
    body_html: `
<h2>Twoje pliki są gotowe</h2>

<p>Dzień dobry,</p>

<p>{{transfer_title}} czeka na Ciebie — wszystko pobierzesz jednym kliknięciem poniżej.</p>

{{#if message}}
<div style="background-color: #f6f6f4; border-left: 4px solid #5C8762; padding: 16px 20px; margin: 20px 0; border-radius: 4px; white-space: pre-line;">{{message}}</div>
{{/if}}

<p style="margin: 28px 0;">
  <a href="{{download_url}}" class="button">Pobierz swoje pliki</a>
</p>

<p style="color: #555555;">Link jest aktywny do {{expiry_date}} i obejmuje pliki w liczbie: {{file_count}}.</p>

<p style="color: #999999; font-size: 13px;">Przycisk nie działa? Skopiuj ten link do przeglądarki:<br>{{download_url}}</p>

<p>Miłego oglądania zdjęć!</p>`,
    body_text: 'Twoje pliki są gotowe\n\nDzień dobry,\n\n{{transfer_title}} czeka na Ciebie — wszystko pobierzesz z linku poniżej.\n{{#if message}}\n\n{{message}}\n{{/if}}\n\nPobierz swoje pliki:\n{{download_url}}\n\nLink jest aktywny do {{expiry_date}} i obejmuje pliki w liczbie: {{file_count}}.\n\nMiłego oglądania zdjęć!',
  },
  transfer_request: {
    subject: 'Prześlij swoje pliki — {{transfer_title}}',
    body_html: `
<h2>Prześlij swoje pliki</h2>

<p>{{transfer_title}}</p>

{{#if message}}<div style="background-color: #f0f8ff; border-left: 4px solid #5C8762; padding: 20px; margin: 20px 0; border-radius: 4px;">
  <p style="margin: 0;">{{message}}</p>
</div>{{/if}}

<p style="margin: 24px 0;">
  <a href="{{upload_url}}" class="button">Prześlij pliki</a>
</p>

<p><strong>Prześlij do:</strong> {{expiry_date}}</p>

<p style="color: #888; font-size: 13px;">Jeśli przycisk nie działa, skopiuj ten link do przeglądarki:<br>{{upload_url}}</p>

<p>Pozdrawiamy,<br>
Twoja instalacja PicPeak</p>`,
    body_text: 'Prześlij swoje pliki\n\n{{transfer_title}}\n{{#if message}}\n{{message}}\n{{/if}}\nPrześlij pliki: {{upload_url}}\n\nPrześlij do: {{expiry_date}}\n\nPozdrawiamy,\nTwoja instalacja PicPeak',
  },
  version_update_available: {
    subject: 'Dostępna aktualizacja PicPeak: wersja {{new_version}}',
    body_html: `
<h2>Dostępna jest nowa wersja PicPeak</h2>

<p>Dobra wiadomość! Dla Twojej instalacji dostępna jest nowa wersja PicPeak.</p>

<div style="background-color: #f0f8ff; border-left: 4px solid #5C8762; padding: 20px; margin: 20px 0; border-radius: 4px;">
  <p style="margin: 0;"><strong>Obecna wersja:</strong> {{current_version}}</p>
  <p style="margin: 10px 0 0 0;"><strong>Nowa wersja:</strong> {{new_version}}</p>
  <p style="margin: 10px 0 0 0;"><strong>Kanał:</strong> {{channel}}</p>
</div>

<h3>Co nowego?</h3>
<p>Sprawdź informacje o wydaniu, aby zobaczyć, co zawiera ta aktualizacja:</p>

<div style="text-align: center; margin: 30px 0;">
  <a href="{{release_notes_url}}" style="display: inline-block; padding: 14px 35px; background-color: #5C8762; color: white; text-decoration: none; border-radius: 5px; font-weight: 600; font-size: 16px;">Zobacz informacje o wydaniu</a>
</div>

<h3>Jak zaktualizować</h3>
<p>Aby zaktualizować instalację, zaloguj się do panelu administracyjnego i kliknij powiadomienie „Dostępna aktualizacja”. Znajdziesz tam instrukcje dla swojego środowiska.</p>

<div style="background-color: #fff3cd; border: 1px solid #ffeaa7; color: #856404; padding: 15px; border-radius: 4px; margin: 20px 0;">
  <p style="margin: 0;"><strong>Przypomnienie:</strong> przed aktualizacją zawsze wykonaj kopię zapasową bazy danych, aby móc ją odtworzyć, gdyby coś poszło nie tak.</p>
</div>

<p>Pozdrawiamy,<br>
Twoja instalacja PicPeak</p>`,
    body_text: 'Dostępna jest nowa wersja PicPeak\n\nDobra wiadomość! Dla Twojej instalacji dostępna jest nowa wersja PicPeak.\n\nObecna wersja: {{current_version}}\nNowa wersja: {{new_version}}\nKanał: {{channel}}\n\nCo nowego?\nSprawdź informacje o wydaniu, aby zobaczyć, co zawiera ta aktualizacja:\n{{release_notes_url}}\n\nJak zaktualizować\nAby zaktualizować instalację, zaloguj się do panelu administracyjnego i kliknij powiadomienie „Dostępna aktualizacja”. Znajdziesz tam instrukcje dla swojego środowiska.\n\nPRZYPOMNIENIE: przed aktualizacją zawsze wykonaj kopię zapasową bazy danych, aby móc ją odtworzyć, gdyby coś poszło nie tak.\n\nPozdrawiamy,\nTwoja instalacja PicPeak',
  },
  version_update_test: {
    subject: '[TEST] Powiadomienie o aktualizacji PicPeak — sprawdzenie konfiguracji',
    body_html: `<h2>To jest testowa wiadomość e-mail</h2>
<p>Otrzymujesz tę wiadomość, ponieważ administrator kliknął
<strong>Wyślij testowy e-mail</strong> na stronie Powiadomienia o aktualizacjach
Twojej instalacji PicPeak.</p>
<div style="background-color: #f0f8ff; border-left: 4px solid #5C8762; padding: 20px; margin: 20px 0; border-radius: 4px;">
  <p style="margin: 0;"><strong>Zainstalowana wersja:</strong> {{current_version}}</p>
  <p style="margin: 10px 0 0 0;"><strong>Kanał:</strong> {{channel}}</p>
  <p style="margin: 10px 0 0 0;"><strong>Adres odbiorcy:</strong> {{recipient_email}}</p>
</div>
<p>Jeśli możesz przeczytać tę wiadomość, konfiguracja SMTP i lista odbiorców
działają prawidłowo. Gdy pojawi się nowa wersja, PicPeak wyśle osobne
powiadomienie z informacjami o wydaniu i instrukcją aktualizacji.</p>
<p style="color: #666; font-size: 13px; margin-top: 30px;">Nie musisz nic robić.
Możesz bezpiecznie usunąć tę wiadomość.</p>`,
    body_text: 'To jest testowa wiadomość e-mail\n\nOtrzymujesz tę wiadomość, ponieważ administrator kliknął „Wyślij testowy e-mail” na stronie Powiadomienia o aktualizacjach Twojej instalacji PicPeak.\n\nZainstalowana wersja: {{current_version}}\nKanał: {{channel}}\nAdres odbiorcy: {{recipient_email}}\n\nJeśli możesz przeczytać tę wiadomość, konfiguracja SMTP i lista odbiorców działają prawidłowo. Gdy pojawi się nowa wersja, PicPeak wyśle osobne powiadomienie z informacjami o wydaniu i instrukcją aktualizacji.\n\nNie musisz nic robić. Możesz bezpiecznie usunąć tę wiadomość.',
  },
  website_contact_admin: {
    subject: 'Zapytanie ze strony od: {{sender_name}}',
    body_html: `<h2>Nowa wiadomość z Twojej strony</h2>
<p><strong>{{sender_name}}</strong> &lt;{{sender_email}}&gt; napisał(a) na stronie <a href="{{page_url}}">{{page_title}}</a>:</p>
<div style="white-space: pre-wrap; padding: 12px 16px; border-left: 3px solid #ddd; margin: 16px 0;">{{message}}</div>
{{#if sender_phone}}<p>Telefon: {{sender_phone}}</p>{{/if}}
{{#if event_date}}<p>Data wydarzenia: {{event_date}}</p>{{/if}}
<p>Odpowiedz na adres {{sender_email}} lub przeczytaj wiadomość w skrzynce:</p>
<p style="text-align: center; margin: 30px 0;"><a href="{{inbox_link}}" class="button">Otwórz wiadomości</a></p>`,
    body_text: 'Nowa wiadomość z Twojej strony\n\n{{sender_name}} <{{sender_email}}> napisał(a) na stronie {{page_title}} ({{page_url}}):\n\n{{message}}\n{{#if sender_phone}}\nTelefon: {{sender_phone}}{{/if}}{{#if event_date}}\nData wydarzenia: {{event_date}}{{/if}}\n\nOdpowiedz na adres {{sender_email}} lub przeczytaj wiadomość w skrzynce: {{inbox_link}}',
  },
  website_contact_confirmation: {
    subject: 'Otrzymaliśmy Twoją wiadomość',
    body_html: `<h2>Dziękujemy za wiadomość</h2>
<p>Otrzymaliśmy ją i wkrótce odpowiemy.</p>
{{#if business_name}}<p>{{business_name}}</p>{{/if}}`,
    body_text: 'Dziękujemy za wiadomość.\n\nOtrzymaliśmy ją i wkrótce odpowiemy.{{#if business_name}}\n\n{{business_name}}{{/if}}',
  },
};

module.exports = { PL_EMAIL_TEMPLATES };
