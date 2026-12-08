import { expect, it } from 'vitest';

// Proves CBMS_TEST_TZ really moved the worker's clock, so a timezone run is not a silent no-op.
// Compares wall-clock readings, not zone names (ICU may report Asia/Katmandu for Asia/Kathmandu).
it.runIf(process.env.CBMS_TEST_TZ)('runs in the requested time zone', () => {
  const zone = process.env.CBMS_TEST_TZ!;
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  for (const iso of ['2026-01-15T12:00:00Z', '2026-07-15T12:00:00Z']) {
    const d = new Date(iso);
    const local = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    expect(local).toBe(fmt.format(d));
  }
});
