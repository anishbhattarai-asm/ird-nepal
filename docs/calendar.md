# The BS calendar

## Dates

Every bill gets its date in Nepal (UTC+05:45, no daylight saving), then its Bikram Sambat date and
fiscal year. The server's time zone never matters: a bill at 23:59 in Kathmandu stays on that day
even on a server in UTC. A test checks the source for local-time calls, and the suite passes with the
clock in time zones from UTC-11 to UTC+14.

- Fiscal years start on Shrawan 1 (month 4): BS 2083-08-22 is in `"2083.084"`, BS 2084-02-10 too.
- IRD dates are `YYYY.MM.DD` ⚠️ (format to confirm in the sandbox).
- `formatBillDates(record)` gives the BS date, AD date and time for a printed bill.

## Where the dates come from

BS month lengths cannot be computed; they are published each year. The SDK bundles a table for
BS 2000 to 2083, generated from `@remotemerge/nepali-date-converter` and checked month by month against
`bikram-sambat` and `nepali-date-converter` (`npm run gen:bs-table` fails if they disagree), and a test
compares every one of its 30,681 days with all three.

## The table ends on BS 2083-12-30 (2027-04-13)

The libraries disagree from BS 2084, so the SDK refuses later dates rather than guess: issuing a bill
dated after the table throws `BsOutOfRangeError`.

- **Warning:** from 60 days before the end (`calendarWarningDays`), `Cbms` emits `calendarExpiring`
  with `{ lastSupportedBs, lastSupportedAd, daysLeft }` at startup and at most once a day, and logs a
  warning (a Node process warning when no logger is set). `cbms.calendarStatus()` and `cbms calendar`
  show the same.
- **Adding a year, no release needed:** once the official calendar is published, put its month
  lengths (Baisakh to Chaitra) in config:

```ts
new Cbms({ ...config, calendar: { extraYears: { 2084: [/* 12 official month lengths */] } } });
```

Years must follow on from 2083 with no gaps, each with 12 months of 29 to 32 days adding up to 365 or
366; a mistake fails at startup. If a later SDK release bundles the same year, the config entry is
accepted only when it matches exactly. `extendCalendar()` does the same for code that converts dates
itself.
