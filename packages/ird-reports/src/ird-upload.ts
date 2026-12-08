// TODO(IRD upload template): build the monthly sales/purchase register Excel for upload to the IRD
// portal. Waiting for the official, current template from the IRD (the user is obtaining it).
//
// When it arrives, match it exactly: sheet name, column order and headers (Nepali and English as
// the template has them), date format (BS, separators, zero padding), number format, and where
// totals go. Add a golden test that compares our output with the template's sample, cell by cell.
// Until then nothing is guessed: an upload in the wrong shape is either refused by the portal or,
// worse, accepted with columns in the wrong place.

export class NotImplementedError extends Error {
  readonly code = 'NOT_IMPLEMENTED';

  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedError';
  }
}

/** Not built yet: needs the official IRD template. Always throws NotImplementedError. */
export function irdUploadWorkbook(..._args: unknown[]): never {
  throw new NotImplementedError(
    'The IRD upload Excel is not built yet: it must match the official IRD template, which has not been obtained. ' +
      'Use salesBook()/creditNoteBook() with toXlsx() for your own records meanwhile.',
  );
}
