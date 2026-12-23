/**
 * contractBlocksService — CRUD for the contract block library.
 *
 * The library is shared across all contracts. System blocks (the seeded
 * ones) cannot be deleted but their body text remains
 * editable so the admin's lawyer can rewrite them. Admin-authored
 * (non-system) blocks can be freely created, edited, and removed.
 *
 * Sections are validated against a fixed enum mirroring
 * contractService.SECTIONS_ORDER — keeping these in sync is the
 * "data-driven all the way down" guarantee (no orphan sections in
 * the DB that the renderer can't display).
 */

const { db, withRetry } = require('../database/db');
const logger = require('../utils/logger');
const { AppError } = require('../utils/errors');
const { hasColumnCached } = require('../utils/schemaCache');

const ALLOWED_SECTIONS = ['basics', 'scope', 'privacy', 'commercial', 'nda', 'closing'];

/**
 * System blocks added to the seed after the CRM migration was already
 * deployed. knex won't re-run an already-applied migration, so the new
 * system blocks listed here need a runtime self-heal — same pattern as
 * `ensureContractEmailTemplatesSeeded` for templates.
 *
 * Each entry must carry every column the row needs. `slug` is the
 * uniqueness key; the seeder is no-op when the row already exists.
 * EN/DE bodies only — non-EN/DE locales stay null until the admin
 * fills them in via the block library UI.
 */
const RUNTIME_SEEDED_BLOCKS = [
  {
    slug: 'quote_line_items_table',
    section: 'scope',
    name: 'Quote line items',
    description: 'Auto-inserts the source quote\'s line items as a table. Body text appears above the table.',
    body_text: 'Service items per quote {{source_quote_number}}:',
    body_text_de: 'Leistungspositionen gemäß Angebot {{source_quote_number}}:',
    is_system: true,
    is_active: true,
  },
  {
    // Closing provisions for a business in the United States. Only a US
    // business's new contracts carry it, in place of the Swiss and German
    // ones (contract/regionalClauses).
    slug: 'closing_jurisdiction_us',
    section: 'closing',
    name: 'Closing provisions (US law)',
    description: 'EXAMPLE — have your lawyer review before sending. Governing law and venue for a business in the United States: the laws of the state where the contractor is based.',
    body_text: `**Governing law and general terms**

This contract is governed by the laws of the state in which the contractor has its principal place of business, without regard to its conflict-of-laws rules.

Any dispute arising out of or in connection with this contract shall be brought in the state or federal courts for the county in which the contractor has its principal place of business, to the extent permitted by law.

If any provision of this contract is held invalid or unenforceable, the remaining provisions remain in full force and effect.

This contract is the entire agreement between the parties on its subject. Changes must be made in writing and signed by both parties; an electronic signature counts as a signature.`,
    body_text_de: `**Anwendbares Recht und allgemeine Bestimmungen**

Dieser Vertrag unterliegt dem Recht des US-Bundesstaates, in dem der Auftragnehmer seinen Hauptgeschäftssitz hat, unter Ausschluss der Kollisionsnormen dieses Rechts.

Streitigkeiten aus oder im Zusammenhang mit diesem Vertrag werden – soweit gesetzlich zulässig – vor den einzelstaatlichen oder Bundesgerichten des County ausgetragen, in dem der Auftragnehmer seinen Hauptgeschäftssitz hat.

Sollte eine Bestimmung dieses Vertrages unwirksam oder nicht durchsetzbar sein, bleiben die übrigen Bestimmungen in vollem Umfang wirksam.

Dieser Vertrag enthält die gesamte Vereinbarung der Parteien über seinen Gegenstand. Änderungen bedürfen der Schriftform und der Unterschrift beider Parteien; eine elektronische Signatur gilt als Unterschrift.`,
    is_system: true,
    is_active: true,
  },
  // ---- United Kingdom (issue 2439) ----
  // Only a UK business's new contracts carry these, in place of the European
  // closing and data-protection clauses and the tiered cancellation fees
  // (contract/regionalClauses). Sources are listed on issue 2439; every text
  // is an example for a UK lawyer to check.
  {
    slug: 'closing_jurisdiction_gb',
    section: 'closing',
    name: 'Closing provisions (UK law)',
    description: 'EXAMPLE — have a UK lawyer review before sending. Governing law and courts of the part of the UK chosen under Settings → Business profile (England and Wales when none is chosen).',
    body_text: `**Governing law and general terms**

This contract is governed by the law of {{governing_law}}, and the courts of {{governing_law}} have jurisdiction over any dispute arising out of or in connection with it. A client who is a consumer and lives in another part of the United Kingdom may also bring proceedings in the courts of the part where they live.

If any provision of this contract is held invalid or unenforceable, the remaining provisions remain in full force and effect.

This contract is the entire agreement between the parties on its subject. Changes must be made in writing; an electronic signature counts as a signature. Nothing in this contract limits the statutory rights of a client who is a consumer.`,
    body_text_de: `**Anwendbares Recht und allgemeine Bestimmungen**

Dieser Vertrag unterliegt dem Recht von {{governing_law}}; für Streitigkeiten aus oder im Zusammenhang mit diesem Vertrag sind die Gerichte von {{governing_law}} zuständig. Ein Auftraggeber, der Verbraucher ist und in einem anderen Teil des Vereinigten Königreichs wohnt, kann auch vor den Gerichten seines Wohnsitzes klagen.

Sollte eine Bestimmung dieses Vertrages unwirksam oder nicht durchsetzbar sein, bleiben die übrigen Bestimmungen in vollem Umfang wirksam.

Dieser Vertrag enthält die gesamte Vereinbarung der Parteien über seinen Gegenstand. Änderungen bedürfen der Schriftform; eine elektronische Signatur gilt als Unterschrift. Die gesetzlichen Rechte eines Auftraggebers, der Verbraucher ist, bleiben unberührt.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'data_protection_uk',
    section: 'privacy',
    name: 'Data protection (UK GDPR)',
    description: 'EXAMPLE — have a UK lawyer review before sending. UK GDPR and Data Protection Act 2018; the photographer is the controller. Check the transfer wording against the Data (Use and Access) Act 2025.',
    body_text: `**Data protection**

The contractor is the controller of the personal data it processes for this contract: the client's contact and order details and, where applicable, images of the client and their guests. It processes this data to perform the contract, to meet its legal obligations (such as keeping accounting records) and, where the client has agreed to it, for the portfolio use set out in this contract. Processing follows the UK General Data Protection Regulation and the Data Protection Act 2018.

Data is kept only as long as these purposes require. Where service providers process data outside the United Kingdom, the contractor puts in place the safeguards UK data protection law requires.

The client has the right to access, rectify and erase their data, to restrict or object to its processing, and to data portability, and may complain to the Information Commission. Further details are in the contractor's privacy notice.`,
    body_text_de: `**Datenschutz**

Der Auftragnehmer ist Verantwortlicher für die personenbezogenen Daten, die er für diesen Vertrag verarbeitet: Kontakt- und Auftragsdaten des Auftraggebers sowie gegebenenfalls Aufnahmen des Auftraggebers und seiner Gäste. Er verarbeitet diese Daten zur Erfüllung des Vertrages, zur Erfüllung gesetzlicher Pflichten (etwa der Aufbewahrung von Buchhaltungsunterlagen) und, soweit der Auftraggeber zugestimmt hat, für die in diesem Vertrag geregelte Portfolio-Nutzung. Die Verarbeitung erfolgt nach der UK General Data Protection Regulation und dem Data Protection Act 2018.

Daten werden nur so lange aufbewahrt, wie diese Zwecke es erfordern. Verarbeiten Dienstleister Daten ausserhalb des Vereinigten Königreichs, stellt der Auftragnehmer die nach britischem Datenschutzrecht erforderlichen Garantien sicher.

Der Auftraggeber hat das Recht auf Auskunft, Berichtigung und Löschung, auf Einschränkung der Verarbeitung, auf Widerspruch und auf Datenübertragbarkeit und kann sich bei der Information Commission beschweren. Weitere Angaben enthält die Datenschutzerklärung des Auftragnehmers.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'moral_rights_gb',
    section: 'scope',
    name: 'Copyright and moral rights (UK)',
    description: 'EXAMPLE — have a UK lawyer review before sending. The photographer owns the copyright (CDPA 1988 s.11) and asserts the right to be identified (s.78).',
    body_text: `**Copyright and the right to be identified**

The contractor owns the copyright in the photographs and films it makes under this contract (Copyright, Designs and Patents Act 1988, section 11). The client receives the usage rights set out in this contract; the copyright itself does not pass to the client.

The contractor asserts its right to be identified as the author of the work under section 78 of the Copyright, Designs and Patents Act 1988. Where the client publishes, exhibits or shares the work, the client names the contractor as its author in a reasonable form.`,
    body_text_de: `**Urheberrecht und Recht auf Namensnennung**

Das Urheberrecht an den Fotos und Filmen, die der Auftragnehmer im Rahmen dieses Vertrages erstellt, liegt beim Auftragnehmer (Copyright, Designs and Patents Act 1988, Section 11). Der Auftraggeber erhält die in diesem Vertrag festgelegten Nutzungsrechte; das Urheberrecht selbst geht nicht auf ihn über.

Der Auftragnehmer macht sein Recht geltend, als Urheber des Werkes genannt zu werden (Section 78 Copyright, Designs and Patents Act 1988). Veröffentlicht, zeigt oder teilt der Auftraggeber das Werk, nennt er den Auftragnehmer in angemessener Form als Urheber.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'portfolio_consent_gb',
    section: 'scope',
    name: 'Portfolio and marketing use (UK)',
    description: 'EXAMPLE — have a UK lawyer review before sending. Consent under CDPA 1988 s.85 for work commissioned for private and domestic purposes; withdrawable. Ask your lawyer whether it needs a separate signature.',
    body_text: `**Portfolio and marketing use**

Where the client commissioned the photographs or films for private and domestic purposes, such as a wedding or a family shoot, section 85 of the Copyright, Designs and Patents Act 1988 gives the client the right not to have copies issued to the public, shown in public or communicated to the public. By signing this contract, the client consents to the contractor using a selection of the work in its portfolio, on its website and social media, and in its own marketing.

The client may withdraw this consent for future use at any time by telling the contractor in writing. Printed material already in circulation stays in circulation; the contractor removes the work from its online channels within a reasonable time.`,
    body_text_de: `**Nutzung für Portfolio und Werbung**

Hat der Auftraggeber die Fotos oder Filme für private Zwecke in Auftrag gegeben, etwa für eine Hochzeit oder ein Familienshooting, hat er nach Section 85 des Copyright, Designs and Patents Act 1988 das Recht, die Verbreitung, öffentliche Vorführung und öffentliche Wiedergabe zu untersagen. Mit der Unterzeichnung dieses Vertrages willigt der Auftraggeber ein, dass der Auftragnehmer eine Auswahl der Aufnahmen in seinem Portfolio, auf seiner Website, in sozialen Medien und für eigene Werbung verwendet.

Der Auftraggeber kann diese Einwilligung jederzeit schriftlich für die Zukunft widerrufen. Bereits gedrucktes Material bleibt im Umlauf; aus seinen Online-Kanälen entfernt der Auftragnehmer die Aufnahmen innert angemessener Frist.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'deposit_cancellation_gb',
    section: 'commercial',
    name: 'Booking deposit and cancellation (UK)',
    description: 'EXAMPLE — have a UK lawyer review before sending. Replaces the tiered cancellation fees for a UK business: a small reservation deposit, further retention limited to unavoidable loss (CMA37 para 6.62, CRA 2015 Sched. 2).',
    body_text: `**Booking deposit and cancellation**

The date is reserved for the client once the booking deposit set out in the quote has been paid. The deposit is a small part of the total price: it secures the date and covers the cost of turning away other work for it. If the client cancels, the contractor keeps the deposit.

If the client cancels, anything the contractor keeps beyond the deposit is limited to the loss it actually suffers and cannot avoid, such as costs already incurred and the profit lost on a date it can no longer rebook. Any payment above that is refunded.

If the contractor has to cancel, it refunds every payment, including the deposit.`,
    body_text_de: `**Buchungsanzahlung und Stornierung**

Der Termin ist für den Auftraggeber reserviert, sobald die im Angebot genannte Buchungsanzahlung bezahlt ist. Die Anzahlung ist ein kleiner Teil des Gesamtpreises: Sie sichert den Termin und deckt den Aufwand, für diesen Tag andere Aufträge abzulehnen. Storniert der Auftraggeber, behält der Auftragnehmer die Anzahlung.

Storniert der Auftraggeber, kann der Auftragnehmer über die Anzahlung hinaus nur den Schaden behalten, der ihm tatsächlich entsteht und den er nicht vermeiden kann, etwa bereits angefallene Kosten und den entgangenen Gewinn für einen Termin, den er nicht mehr neu vergeben kann. Darüber hinausgehende Zahlungen werden erstattet.

Muss der Auftragnehmer absagen, erstattet er alle Zahlungen einschliesslich der Anzahlung.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'consumer_cancellation_gb',
    section: 'commercial',
    name: 'Right to cancel within 14 days (UK consumers)',
    description: 'EXAMPLE — have a UK lawyer review before sending. Consumer Contracts Regulations 2013 (regs 29–36, Sched. 3 model form). Added for consumer customers only. Open question: whether reg 28(1)(h) exempts date-bound shoots.',
    body_text: `**Your right to cancel**

If you are a consumer and this contract was made at a distance (for example online or by email) or away from the contractor's business premises, you have the right to cancel it within 14 days of the day it was made, without giving any reason (Consumer Contracts (Information, Cancellation and Additional Charges) Regulations 2013).

To cancel, tell the contractor of your decision by a clear statement, for example by email or by letter to the address in this contract. You may use the model cancellation form below, but you don't have to. It is enough to send your notice before the 14 days have passed.

If you cancel, the contractor refunds all payments it has received from you without undue delay, and no later than 14 days after it is told of your decision, using the same means of payment.

If you asked for the services to begin during the cancellation period, you pay an amount in proportion to what has been provided until you told the contractor you are cancelling. Once the services have been fully performed at your express request, and you acknowledged that you then lose the right to cancel, you can no longer cancel.

**Model cancellation form**

To {{issuer_company_name}}, {{issuer_address}}:

I/We hereby give notice that I/We cancel my/our contract for the supply of the following service: ______

Ordered on: ______

Name of consumer(s): ______

Address of consumer(s): ______

Signature of consumer(s) (only if this form is notified on paper): ______

Date: ______`,
    body_text_de: `**Ihr Widerrufsrecht**

Sind Sie Verbraucher und wurde dieser Vertrag im Fernabsatz (etwa online oder per E-Mail) oder ausserhalb der Geschäftsräume des Auftragnehmers geschlossen, können Sie ihn innerhalb von 14 Tagen ab Vertragsschluss ohne Angabe von Gründen widerrufen (Consumer Contracts (Information, Cancellation and Additional Charges) Regulations 2013).

Um zu widerrufen, teilen Sie dem Auftragnehmer Ihren Entschluss mit einer eindeutigen Erklärung mit, etwa per E-Mail oder per Brief an die Adresse in diesem Vertrag. Sie können das folgende Muster-Widerrufsformular verwenden, müssen es aber nicht. Zur Wahrung der Frist genügt es, die Erklärung vor Ablauf der 14 Tage abzusenden.

Wenn Sie widerrufen, erstattet der Auftragnehmer alle von Ihnen erhaltenen Zahlungen unverzüglich, spätestens 14 Tage nach Eingang Ihres Widerrufs, über dasselbe Zahlungsmittel.

Haben Sie verlangt, dass die Leistungen während der Widerrufsfrist beginnen, zahlen Sie einen Betrag, der dem Anteil der bis zu Ihrem Widerruf erbrachten Leistungen entspricht. Sind die Leistungen auf Ihr ausdrückliches Verlangen vollständig erbracht und haben Sie bestätigt, dass Sie damit Ihr Widerrufsrecht verlieren, können Sie nicht mehr widerrufen.

**Muster-Widerrufsformular**

An {{issuer_company_name}}, {{issuer_address}}:

Hiermit widerrufe(n) ich/wir den von mir/uns abgeschlossenen Vertrag über die Erbringung der folgenden Dienstleistung: ______

Bestellt am: ______

Name des/der Verbraucher(s): ______

Anschrift des/der Verbraucher(s): ______

Unterschrift des/der Verbraucher(s) (nur bei Mitteilung auf Papier): ______

Datum: ______`,
    is_system: true,
    is_active: true,
  },
  // Ireland (IE) EXAMPLE clauses. Added because our studio is based in Ireland
  // and mirrors the UK 6-clause structure (contract/regionalClauses); every
  // text is an example for an Irish solicitor to review before sending.
  {
    slug: 'closing_jurisdiction_ie',
    section: 'closing',
    name: 'Closing provisions (Irish law)',
    description: 'EXAMPLE — have an Irish solicitor review before sending. Governing law and courts of Ireland, severability, entire agreement, e-signature, and statutory consumer rights.',
    body_text: `**Governing law and general terms**

This contract is governed by the laws of {{governing_law}}, and the courts of {{governing_law}} have jurisdiction over any dispute arising out of or in connection with it. Nothing in this contract limits the statutory rights of a client who is a consumer under the Consumer Rights Act 2022.

If any provision of this contract is held invalid or unenforceable, the remaining provisions remain in full force and effect.

This contract is the entire agreement between the parties on its subject. Changes must be made in writing; an electronic signature counts as a signature.`,
    body_text_de: `**Anwendbares Recht und allgemeine Bestimmungen**

Dieser Vertrag unterliegt irischem Recht; für Streitigkeiten aus oder im Zusammenhang mit diesem Vertrag sind die Gerichte von {{governing_law}} zuständig. Die gesetzlichen Rechte eines Auftraggebers, der Verbraucher im Sinne des Consumer Rights Act 2022 ist, bleiben unberührt.

Sollte eine Bestimmung dieses Vertrages unwirksam oder nicht durchsetzbar sein, bleiben die übrigen Bestimmungen in vollem Umfang wirksam.

Dieser Vertrag enthält die gesamte Vereinbarung der Parteien über seinen Gegenstand. Änderungen bedürfen der Schriftform; eine elektronische Signatur gilt als Unterschrift.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'data_protection_ie',
    section: 'privacy',
    name: 'Data protection (Irish GDPR / DPA 2018)',
    description: 'EXAMPLE — have an Irish solicitor review before sending. EU GDPR and Irish Data Protection Act 2018; complaints to the Data Protection Commission (DPC).',
    body_text: `**Data protection**

The contractor is the controller of the personal data it processes for this contract: the client's contact and order details and, where applicable, images of the client and their guests. It processes this data to perform the contract, to meet its legal obligations (such as keeping accounting records) and, where the client has agreed to it, for the portfolio use set out in this contract. Processing follows the EU General Data Protection Regulation (GDPR) and the Irish Data Protection Act 2018.

Data is kept only as long as these purposes require. Where service providers process data outside the European Economic Area, the contractor puts in place the safeguards required by Chapter V of the GDPR.

The client has the right to access, rectify and erase their data, to restrict or object to its processing, and to data portability, and may lodge a complaint with the Data Protection Commission (DPC). Further details are in the contractor's privacy notice.`,
    body_text_de: `**Datenschutz**

Der Auftragnehmer ist Verantwortlicher für die personenbezogenen Daten, die er für diesen Vertrag verarbeitet: Kontakt- und Auftragsdaten des Auftraggebers sowie gegebenenfalls Aufnahmen des Auftraggebers und seiner Gäste. Er verarbeitet diese Daten zur Erfüllung des Vertrages, zur Erfüllung gesetzlicher Pflichten (etwa der Aufbewahrung von Buchhaltungsunterlagen) und, soweit der Auftraggeber zugestimmt hat, für die in diesem Vertrag geregelte Portfolio-Nutzung. Die Verarbeitung erfolgt nach der EU-Datenschutz-Grundverordnung (DSGVO) und dem irischen Data Protection Act 2018.

Daten werden nur so lange aufbewahrt, wie diese Zwecke es erfordern. Verarbeiten Dienstleister Daten ausserhalb des Europäischen Wirtschaftsraums, stellt der Auftragnehmer die nach Kapitel V der DSGVO erforderlichen Garantien sicher.

Der Auftraggeber hat das Recht auf Auskunft, Berichtigung und Löschung, auf Einschränkung der Verarbeitung, auf Widerspruch und auf Datenübertragbarkeit und kann Beschwerde bei der Data Protection Commission (DPC) einlegen. Weitere Angaben enthält die Datenschutzerklärung des Auftragnehmers.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'moral_rights_ie',
    section: 'scope',
    name: 'Copyright and moral rights (Ireland)',
    description: 'EXAMPLE — have an Irish solicitor review before sending. Photographer owns copyright (CRRA 2000) and retains the automatic paternity right (s.107).',
    body_text: `**Copyright and the right to be identified**

The contractor owns the copyright in the photographs and films it makes under this contract under the Copyright and Related Rights Act 2000. The client receives the usage rights set out in this contract; copyright is not assigned unless expressly agreed in writing (section 120).

The contractor retains the moral right to be identified as the author of the photographs and films under section 107 of the Copyright and Related Rights Act 2000.`,
    body_text_de: `**Urheberrecht und Namensnennungsrecht**

Das Urheberrecht an den im Rahmen dieses Vertrages erstellten Fotografien und Filmen verbleibt gemäss dem Copyright and Related Rights Act 2000 beim Auftragnehmer. Der Auftraggeber erhält die in diesem Vertrag vereinbarten Nutzungsrechte; eine Übertragung des Urheberrechts erfolgt nur bei ausdrücklicher schriftlicher Vereinbarung (Section 120).

Dem Auftragnehmer steht das gesetzliche Urheberpersönlichkeitsrecht auf Namensnennung gemäss Section 107 des Copyright and Related Rights Act 2000 zu.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'portfolio_consent_ie',
    section: 'scope',
    name: 'Portfolio and marketing use (Ireland, CRRA s.114)',
    description: 'EXAMPLE — have an Irish solicitor review before sending. Addresses the commissioner privacy right in private/domestic commissions (CRRA 2000 s.114) and GDPR opt-in/opt-out.',
    body_text: `**Portfolio and marketing use**

For photographs or films commissioned for private and domestic purposes, the client has a statutory right to privacy under section 114 of the Copyright and Related Rights Act 2000 and the contractor will not make them available to the public without the client's consent.

If the client separately opts in, the contractor may display selected images from the shoot on its website, social media and printed portfolio to showcase its work. The client may withdraw this consent at any time by writing to the contractor, after which the contractor will stop new uses and remove published images where reasonably practicable.`,
    body_text_de: `**Portfolio- und Marketingnutzung**

Bei für private und häusliche Zwecke in Auftrag gegebenen Fotografien oder Filmen hat der Auftraggeber ein gesetzliches Privatsphärerecht gemäss Section 114 des Copyright and Related Rights Act 2000; der Auftragnehmer macht diese ohne Einwilligung des Auftraggebers nicht öffentlich zugänglich.

Sofern der Auftraggeber gesondert einwilligt, darf der Auftragnehmer ausgewählte Aufnahmen zur Eigenwerbung auf seiner Website, in sozialen Medien und im gedruckten Portfolio zeigen. Der Auftraggeber kann diese Einwilligung jederzeit schriftlich widerrufen.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'deposit_cancellation_ie',
    section: 'commercial',
    name: 'Booking deposit and cancellation (Ireland)',
    description: 'EXAMPLE — have an Irish solicitor review before sending. Reservation deposit and proportionate cancellation fees under the Consumer Rights Act 2022.',
    body_text: `**Booking deposit and cancellation**

To reserve the date, the client pays the booking deposit stated in the quote or invoice. The deposit secures the contractor's availability for the agreed date and is deducted from the final balance.

If the client cancels after any statutory cooling-off period has ended, the contractor may retain or charge only a proportionate sum reflecting the reasonable costs already incurred and net losses that cannot reasonably be mitigated (for example if the date cannot be re-booked). Any balance paid above that amount is refunded promptly.`,
    body_text_de: `**Anzahlung und Stornierung**

Zur verbindlichen Reservierung des Termins leistet der Auftraggeber die im Angebot oder in der Rechnung genannte Anzahlung. Sie wird auf die Schlussrechnung angerechnet.

Storniert der Auftraggeber nach Ablauf einer etwaigen gesetzlichen Widerrufsfrist, darf der Auftragnehmer nur einen verhältnismässigen Betrag einbehalten oder berechnen, der die bereits entstandenen angemessenen Kosten und nicht vermeidbaren Verluste abdeckt. Darüber hinaus geleistete Beträge werden unverzüglich erstattet.`,
    is_system: true,
    is_active: true,
  },
  {
    slug: 'consumer_cancellation_ie',
    section: 'commercial',
    name: 'Consumer 14-day cancellation notice (Ireland)',
    description: 'EXAMPLE — have an Irish solicitor review before sending. Distance contract 14-day cooling-off right and model cancellation form under the Consumer Rights Act 2022 (Part 5, which replaced S.I. 484/2013).',
    body_text: `**Your right to cancel**

If you are a consumer and this contract was concluded at a distance (for example online or by email) or off-premises, you have the right to cancel it within 14 days of the day it was concluded, without giving any reason (Consumer Rights Act 2022, Part 5).

To cancel, inform the contractor of your decision by a clear statement (for example by email or letter to the address in this contract). You may use the model cancellation form below, but it is not obligatory. Sending your notice before the 14-day period expires is sufficient.

If you cancel, the contractor will refund all payments received from you without undue delay and no later than 14 days from the day on which it is informed of your decision, using the same means of payment.

If you requested the services to begin during the 14-day cancellation period, you must pay an amount in proportion to what has been provided until you communicated your cancellation. Once the service has been fully performed with your prior express consent and acknowledgement that you lose your right to cancel upon full performance, the right to cancel no longer applies.

**Model cancellation form**

To {{issuer_company_name}}, {{issuer_address}}:

I/We hereby give notice that I/We cancel my/our contract for the supply of the following service: ______

Ordered on: ______

Name of consumer(s): ______

Address of consumer(s): ______

Signature of consumer(s) (only if this form is notified on paper): ______

Date: ______`,
    body_text_de: `**Ihr Widerrufsrecht**

Sind Sie Verbraucher und wurde dieser Vertrag im Fernabsatz (etwa online oder per E-Mail) oder ausserhalb von Geschäftsräumen geschlossen, können Sie ihn innerhalb von 14 Tagen ab Vertragsschluss ohne Angabe von Gründen widerrufen (Consumer Rights Act 2022).

Um zu widerrufen, teilen Sie dem Auftragnehmer Ihren Entschluss mit einer eindeutigen Erklärung mit (z. B. per E-Mail oder Brief an die Adresse in diesem Vertrag). Sie können das Muster-Widerrufsformular unten verwenden, müssen es aber nicht.

Wenn Sie widerrufen, erstattet der Auftragnehmer alle erhaltenen Zahlungen unverzüglich, spätestens binnen 14 Tagen ab Eingang Ihres Widerrufs, über dasselbe Zahlungsmittel.

Haben Sie verlangt, dass die Dienstleistungen während der Widerrufsfrist beginnen, zahlen Sie einen anteiligen Betrag für die bis zum Widerruf erbrachten Leistungen. Wurde die Dienstleistung mit Ihrer ausdrücklichen Zustimmung und Kenntnis vom Verlust des Widerrufsrechts vollständig erbracht, erlischt das Widerrufsrecht.

**Muster-Widerrufsformular**

An {{issuer_company_name}}, {{issuer_address}}:

Hiermit widerrufe(n) ich/wir den von mir/uns abgeschlossenen Vertrag über die Erbringung der folgenden Dienstleistung: ______

Bestellt am: ______

Name des/der Verbraucher(s): ______

Anschrift des/der Verbraucher(s): ______

Unterschrift des/der Verbraucher(s) (nur bei Mitteilung auf Papier): ______

Datum: ______`,
    is_system: true,
    is_active: true,
  },
];

// Module-scope flag so the seed check runs once per process. The
// underlying queries are still idempotent — this just saves the round
// trip on every listBlocks / createContract call.
let _systemBlocksSeeded = false;

/**
 * Self-heal: insert any RUNTIME_SEEDED_BLOCKS entries that don't yet
 * exist in contract_blocks. Called from listBlocks + createContract
 * paths so new system blocks appear automatically on installs that
 * applied an earlier version of the CRM migration. Idempotent.
 */
async function ensureSystemBlocksSeeded() {
  if (_systemBlocksSeeded) return [];
  if (!(await db.schema.hasTable('contract_blocks'))) return [];
  const newlyInserted = [];
  for (const def of RUNTIME_SEEDED_BLOCKS) {
    try {
      const existing = await db('contract_blocks').where({ slug: def.slug }).first();
      if (existing) {
        // Self-heal system blocks previously seeded with an invalid section
        // (e.g. IE deposit/cancellation blocks seeded with 'payment' instead of 'commercial').
        const isSystem = existing.is_system === true || existing.is_system === 1 || existing.is_system === '1';
        if (isSystem && !ALLOWED_SECTIONS.includes(existing.section)) {
          await db('contract_blocks')
            .where({ id: existing.id })
            .update({ section: def.section, updated_at: new Date().toISOString() });
          // Repair draft child rows copied from the invalid section; never mutate
          // frozen sent/signed contracts or published/superseded template versions.
          if (await db.schema.hasTable('contract_block_inclusions')) {
            const draftContractIds = await db('contracts').where({ status: 'draft' }).pluck('id');
            if (draftContractIds.length > 0) {
              const { auditedUpdate } = require('./accountingHistory');
              await auditedUpdate(
                db,
                'contract_block_inclusions',
                (qb) => qb
                  .where({ block_id: existing.id })
                  .whereNotIn('section', ALLOWED_SECTIONS)
                  .whereIn('contract_id', draftContractIds),
                { section: def.section },
                { actor: 'system', source: 'contractBlocksService.selfHeal' },
              );
            }
          }
          if (await db.schema.hasTable('contract_template_version_items')) {
            await db('contract_template_version_items')
              .where({ block_id: existing.id })
              .whereNotIn('section', ALLOWED_SECTIONS)
              .whereIn('version_id', db('contract_template_versions').select('id').where({ status: 'draft' }))
              .update({ section: def.section });
          }
          logger.info(`Self-healed invalid section for system contract block ${def.slug}: ${existing.section} -> ${def.section}`);
        }
        continue;
      }
      // display_order = current MAX in the target section + 1 so the
      // new block sorts to the end. Matches the migration's behaviour.
      const maxOrderRow = await db('contract_blocks')
        .where({ section: def.section })
        .max('display_order as max').first();
      const nextOrder = (maxOrderRow?.max || 0) + 1;
      await db('contract_blocks').insert({
        ...def,
        display_order: nextOrder,
        created_at: new Date(),
        updated_at: new Date(),
      });
      newlyInserted.push(def.slug);
      logger.info(`Self-healed missing system contract block at runtime: ${def.slug}`);
    } catch (err) {
      logger.error(`Failed to seed system contract block ${def.slug}`, { message: err.message });
      // Keep _systemBlocksSeeded=false so the next call retries.
      return newlyInserted;
    }
  }
  _systemBlocksSeeded = true;
  return newlyInserted;
}

function ensureSection(section) {
  if (!ALLOWED_SECTIONS.includes(section)) {
    throw new AppError(
      `Invalid section '${section}'. Must be one of: ${ALLOWED_SECTIONS.join(', ')}`,
      400,
      'INVALID_SECTION',
    );
  }
}

function slugify(name) {
  const base = String(name || 'block')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  // Append a 6-hex suffix so admin-authored blocks don't collide with
  // each other or with seeded slugs.
  const suffix = require('crypto').randomBytes(3).toString('hex');
  return `${base || 'block'}_${suffix}`;
}

async function listBlocks({ section, includeInactive = false, forNewContract = false, customerAccountId = null } = {}) {
  // Self-heal before reading so a system block added after the CRM
  // migration was deployed appears in the
  // library UI immediately on first GET, without needing a fresh
  // install. Safe to call repeatedly — guarded by _systemBlocksSeeded.
  await ensureSystemBlocksSeeded();
  const blocks = await withRetry(async () => {
    let q = db('contract_blocks').select('*');
    if (section) q = q.where({ section });
    if (!includeInactive) q = q.where({ is_active: true });
    q = q.orderBy('section', 'asc').orderBy('display_order', 'asc').orderBy('id', 'asc');
    return await q;
  });
  if (!forNewContract) return blocks;
  // What a new contract starts from: the clauses for the business's legal
  // system, and — once the editor names the customer — without the UK
  // consumer clause for a business customer, which createContract would drop
  // anyway. The library and the template editor still list them all.
  const { profile } = await require('./businessProfileService').getProfile();
  const customer = customerAccountId
    ? await db('customer_accounts').where({ id: customerAccountId }).first()
    : null;
  return require('./contract/regionalClauses').systemBlocksFor(blocks, profile?.country_code, customer || null);
}

async function getBlockById(id) {
  return await db('contract_blocks').where({ id }).first();
}

async function createBlock(payload) {
  if (!payload.name || !String(payload.name).trim()) {
    throw new AppError('Block name is required', 400);
  }
  ensureSection(payload.section);
  if (!payload.bodyText || !String(payload.bodyText).trim()) {
    throw new AppError('Block body (EN) is required', 400);
  }

  const slug = payload.slug && /^[a-z0-9_]+$/.test(payload.slug)
    ? payload.slug
    : slugify(payload.name);

  // Ensure slug uniqueness (regenerate on the rare collision).
  let finalSlug = slug;
  let attempt = 0;
  while (await db('contract_blocks').where({ slug: finalSlug }).first()) {
    attempt += 1;
    finalSlug = slugify(payload.name);
    if (attempt > 5) {
      throw new AppError('Could not generate a unique block slug', 500);
    }
  }

  const row = {
    slug: finalSlug,
    section: payload.section,
    name: String(payload.name).trim().slice(0, 128),
    description: payload.description ? String(payload.description).slice(0, 255) : null,
    body_text: String(payload.bodyText),
    body_text_de: payload.bodyTextDe ? String(payload.bodyTextDe) : null,
    is_system: false,
    is_active: payload.isActive !== false,
    display_order: Number.isFinite(payload.displayOrder) ? Number(payload.displayOrder) : 100,
    created_at: new Date(),
    updated_at: new Date(),
  };
  // Schema-drift guard — on an install whose contract_blocks table lacks
  // these columns, only EN+DE bodies persist; the other five fields are
  // accepted from the payload but silently dropped.
  for (const [field, payloadKey] of [
    ['body_text_ru', 'bodyTextRu'],
    ['body_text_pt', 'bodyTextPt'],
    ['body_text_nl', 'bodyTextNl'],
    ['body_text_fr', 'bodyTextFr'],
    ['body_text_pl', 'bodyTextPl'],
  ]) {
    if (payload[payloadKey] != null
        && await hasColumnCached('contract_blocks', field)) {
      row[field] = payload[payloadKey] ? String(payload[payloadKey]) : null;
    }
  }

  const inserted = await db('contract_blocks').insert(row).returning('id');
  const id = typeof inserted[0] === 'object' ? inserted[0].id : inserted[0];
  return await getBlockById(id);
}

/**
 * Update a block. System blocks: every field is editable so the
 * admin's lawyer can rewrite the body text in place. The only
 * protection on system blocks is that they can't be hard-deleted —
 * an admin who wants to retire one toggles `is_active=false`.
 */
async function updateBlock(id, payload) {
  const existing = await getBlockById(id);
  if (!existing) throw new AppError('Block not found', 404);

  const updates = { updated_at: new Date() };
  if ('section' in payload) {
    ensureSection(payload.section);
    updates.section = payload.section;
  }
  if ('name' in payload) {
    if (!payload.name || !String(payload.name).trim()) {
      throw new AppError('Block name is required', 400);
    }
    updates.name = String(payload.name).trim().slice(0, 128);
  }
  if ('description' in payload) {
    updates.description = payload.description ? String(payload.description).slice(0, 255) : null;
  }
  if ('bodyText' in payload) {
    if (!payload.bodyText || !String(payload.bodyText).trim()) {
      throw new AppError('Block body (EN) is required', 400);
    }
    updates.body_text = String(payload.bodyText);
  }
  if ('bodyTextDe' in payload) {
    updates.body_text_de = payload.bodyTextDe ? String(payload.bodyTextDe) : null;
  }
  // Same schema-drift guard as createBlock — accept ru/pt/nl/fr only
  // when the column actually exists, so beta installs running this
  // service against a not-yet-migrated DB don't throw.
  for (const [field, payloadKey] of [
    ['body_text_ru', 'bodyTextRu'],
    ['body_text_pt', 'bodyTextPt'],
    ['body_text_nl', 'bodyTextNl'],
    ['body_text_fr', 'bodyTextFr'],
    ['body_text_pl', 'bodyTextPl'],
  ]) {
    if (payloadKey in payload
        && await hasColumnCached('contract_blocks', field)) {
      updates[field] = payload[payloadKey] ? String(payload[payloadKey]) : null;
    }
  }
  if ('isActive' in payload) {
    updates.is_active = payload.isActive !== false;
  }
  if ('displayOrder' in payload && Number.isFinite(payload.displayOrder)) {
    updates.display_order = Number(payload.displayOrder);
  }

  await db('contract_blocks').where({ id }).update(updates);
  return await getBlockById(id);
}

/**
 * Hard-delete an admin-authored block. System blocks refuse delete —
 * the admin must `deactivate` (toggle `is_active=false`) instead.
 *
 * Active inclusions on existing contracts are protected by the FK
 * ON DELETE RESTRICT — deleting a block that's still referenced will
 * raise a DB error which we catch and surface as a clean 409.
 */
async function deleteBlock(id) {
  const existing = await getBlockById(id);
  if (!existing) throw new AppError('Block not found', 404);
  if (existing.is_system) {
    throw new AppError(
      'System blocks cannot be deleted. Toggle them inactive instead so they remain available for audit on old contracts.',
      409,
      'SYSTEM_BLOCK_PROTECTED',
    );
  }
  try {
    await db('contract_blocks').where({ id }).del();
  } catch (err) {
    if (/foreign key|FOREIGN KEY|RESTRICT/i.test(err.message)) {
      throw new AppError(
        'This block is referenced by one or more contracts. Toggle it inactive instead of deleting.',
        409,
        'BLOCK_IN_USE',
      );
    }
    throw err;
  }
  return { id };
}

/** Forget the once-per-process seed check after a restore replaces the database. */
function forgetSeeded() {
  _systemBlocksSeeded = false;
}

module.exports = {
  listBlocks,
  getBlockById,
  createBlock,
  updateBlock,
  deleteBlock,
  ensureSystemBlocksSeeded,
  forgetSeeded,
  ALLOWED_SECTIONS,
};
