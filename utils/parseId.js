const ApiError = require('./ApiError');

// Validasi ID numerik positif dari parameter URL atau body
function parseId(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ApiError(400, `${label} tidak valid.`);
  }
  return n;
}

module.exports = parseId;