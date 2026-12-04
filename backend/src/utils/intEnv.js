/** A positive integer from the environment, else `fallback` (unset, empty, zero, negative or not a number). */
const intEnv = (name, fallback) => {
  const value = parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

module.exports = { intEnv };
