import { describe, expect, it } from 'vitest';
import { shouldRetryConstantBitrate, shouldRetryWithCopies } from '../src/domain/exportRetry';

describe('shouldRetryWithCopies', () => {
  it('retries a decoding failure when the host can make copies', () => {
    expect(shouldRetryWithCopies('EncodingError: Decoding error.', false, true)).toBe(true);
  });

  it('does not retry when the person cancelled', () => {
    expect(shouldRetryWithCopies('EncodingError: Decoding error.', true, true)).toBe(false);
  });

  it('does not retry when the host cannot make copies', () => {
    expect(shouldRetryWithCopies('EncodingError: Decoding error.', false, false)).toBe(false);
  });

  it('does not retry other failures', () => {
    expect(shouldRetryWithCopies('Não foi possível gravar o arquivo', false, true)).toBe(false);
  });
});

describe('shouldRetryConstantBitrate', () => {
  it('retries an encoder init failure of an adaptive export', () => {
    expect(shouldRetryConstantBitrate('Encoder initialization error.', false, true)).toBe(true);
  });
  it('does not retry decoder failures, cancels or non-adaptive exports', () => {
    expect(shouldRetryConstantBitrate('EncodingError: Decoding error.', false, true)).toBe(false);
    expect(shouldRetryConstantBitrate('Encoder initialization error.', true, true)).toBe(false);
    expect(shouldRetryConstantBitrate('Encoder initialization error.', false, false)).toBe(false);
  });
});
