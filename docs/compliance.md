# Compliance

IRD approval is for your whole billing product, not for this SDK. The SDK gives you the pieces an
approval usually looks at ⚠️ (confirm against the current e-billing directive); your app has to use them.

| Requirement | How |
|:-|:-|
| Bills cannot be deleted or edited | There is no delete. The payload is frozen at issue and hash-checked before every send; an edited bill is REJECTED and audited as `tamper`. The SQL adapters' triggers refuse deletes. Corrections are a credit note plus a new bill. |
| Sequential numbers per fiscal year | `issueInvoice(input, { series: 'INV' })` and `issueCreditNote(input, { series: 'CN' })`: one sequence per shop, series and fiscal year, from a counter in storage, taken only after validation so a rejected bill leaves no gap. `cbms.numbering.next(tenantId, series)` gives a number directly. |
| Audit trail | An append-only entry for every issue, sync, rejection, failure, login failure, retry, resume, print, tamper and credential change. Pass `actor` (who did it) on inputs and calls. `cbms.auditLog(tenantId, recordId)` reads it; `cbms show <id>` prints it. |
| Reprints marked as copies | `cbms.markPrinted(id)` returns `null` for the first print and `"Copy of original - n"` after. |
| BS and AD dates on the bill | `formatBillDates(record)`: BS date, AD date and time in Nepal. |
| Statutory books | `@cbms-local/ird-reports` (see [reports](reports.md)). |
| Credential changes recorded | `cbms.credentialsChanged(tenantId, actor)` when your app changes a shop's IRD login; the SDK also notices changes by itself while running. |

Numbers look like `INV-83/84-000123`; `config.numbering.format` changes the pattern. The fiscal year
comes from the bill's own date, so a late entry for last year takes last year's sequence.

## Also on you

- **Data residency** ⚠️: IRD rules require cloud billing servers to be in Nepal. The SDK cannot check
  where it runs.
- **The printed bill:** layout, PAN, "Tax invoice" wording and the reprint label are your app's. The
  example POS shows one way.
- **The ⚠️ defaults:** run the M0 sandbox probes and set the switches before going live.
