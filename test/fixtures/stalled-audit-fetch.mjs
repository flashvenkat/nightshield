// Synthetic test preload: no network or inference is performed.
if (process.env.NIGHTSHIELD_SYNTHETIC_STALL === '1') {
  globalThis.fetch = () => new Promise(() => {});
}
