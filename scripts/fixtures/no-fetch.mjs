// Used only in isolated CLI test subprocesses that exercise unavailable-network behavior.
globalThis.fetch = async () => {
  throw new Error('Network is unavailable in this CLI test fixture');
};
