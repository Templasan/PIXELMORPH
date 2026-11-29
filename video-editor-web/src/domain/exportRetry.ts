/**
 * Whether a failed export gets one more try from 1080p copies: the device could not decode a
 * source, the person did not cancel, and the host can make the copies.
 */
export function shouldRetryWithCopies(message: string, cancelled: boolean, canMakeCopies: boolean): boolean {
  return !cancelled && canMakeCopies && /decod/i.test(message);
}

/**
 * Whether a failed export gets one more try with a constant bitrate: variable bitrate was in use
 * (adaptive export), the encoder failed (not the decoder), and the person did not cancel.
 */
export function shouldRetryConstantBitrate(message: string, cancelled: boolean, adaptive: boolean): boolean {
  return !cancelled && adaptive && /encod/i.test(message) && !/decod/i.test(message);
}
